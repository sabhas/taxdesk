import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { WEB_SECURITY_HEADERS } from '../middleware/security.js';
import {
  createTestHarness,
  seedFirm,
  seedUser,
  sessionCookieFor,
  type TestHarness,
} from '../testing/harness.js';
import { registerWebRoutes, resolveInside } from './web.js';

const ENV = { ENVIRONMENT: 'development', RELEASE_VERSION: 't' } as const;

let dist: string;
let harness: TestHarness;
let cookie: string;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  dist = mkdtempSync(join(tmpdir(), 'taxdesk-web-'));
  mkdirSync(join(dist, 'assets'));
  mkdirSync(join(dist, 'help', 'staff'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>shell</title>');
  writeFileSync(join(dist, 'assets', 'app-abc123.js'), 'console.log(1)');
  writeFileSync(join(dist, 'help', 'index.html'), '<h1>Help home</h1>');
  writeFileSync(join(dist, 'help', 'staff', 'cases.html'), '<h1>Cases help</h1>');
  writeFileSync(join(tmpdir(), 'taxdesk-secret.txt'), 'outside the web root');

  harness = createTestHarness();
  await seedFirm(harness);
  const { user } = await seedUser(harness, {
    username: 'staff',
    password: 'pw',
    mfaEnrolled: true,
  });
  cookie = (await sessionCookieFor(harness, user)).cookie;
  app = createApp({
    dependencyFactory: () => Promise.resolve(harness.dependencies),
    clock: harness.now,
  });
  registerWebRoutes(app, { distDir: dist });
});

afterAll(() => {
  rmSync(dist, { recursive: true, force: true });
  rmSync(join(tmpdir(), 'taxdesk-secret.txt'), { force: true });
});

function get(path: string, headers: Record<string, string> = {}, method = 'GET') {
  return app.request(`http://taxdesk.test${path}`, { method, headers }, ENV);
}

describe('web app from the API origin', () => {
  it('serves the app shell at / with the web security headers', async () => {
    const response = await get('/');
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(await response.text()).toContain('<title>shell</title>');
    expect(response.headers.get('Cache-Control')).toBe('no-cache');
    for (const [name, value] of Object.entries(WEB_SECURITY_HEADERS)) {
      expect(response.headers.get(name)).toBe(value);
    }
  });

  it('serves fingerprinted assets as immutable', async () => {
    const response = await get('/assets/app-abc123.js');
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
  });

  it.each(['/cases', '/clients/0198-abc/edit', '/settings/firm'])(
    'falls back to the app shell for the client-side route %s',
    async (path) => {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('<title>shell</title>');
    },
  );

  it('answers HEAD without a body', async () => {
    const response = await get('/', {}, 'HEAD');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
    expect(response.headers.get('Content-Length')).not.toBeNull();
  });

  it('returns 404 for a missing file rather than the shell', async () => {
    const response = await get('/assets/missing.js');
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('shell');
  });

  it('leaves /api and /health to the API, including its JSON 404', async () => {
    const health = await get('/health');
    expect(health.status).toBe(200);
    expect((await health.json<{ environment: string }>()).environment).toBe('development');
    const unknown = await get('/api/v1/nope');
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get('Content-Type')).toContain('application/problem+json');
  });

  it.each([
    '/../../etc/passwd',
    '/%2e%2e/%2e%2e/etc/passwd',
    '/..%2f..%2ftaxdesk-secret.txt',
    '/a%00b',
  ])('does not serve files outside the web root (%s)', async (path) => {
    const body = await (await get(path)).text();
    expect(body).not.toContain('outside the web root');
    expect(body).not.toContain('root:');
  });
});

describe('resolveInside', () => {
  it('stays within the root', () => {
    expect(resolveInside('/srv/web', '/assets/a.js')).toBe('/srv/web/assets/a.js');
    expect(resolveInside('/srv/web', '/../secret')).toBeUndefined();
    expect(resolveInside('/srv/web', '/%2e%2e/secret')).toBeUndefined();
    expect(resolveInside('/srv/web', '/a\\..\\b')).toBeUndefined();
    expect(resolveInside('/srv/web', '/%E0%A4%A')).toBeUndefined();
  });
});

describe('staff help gate (TD-806)', () => {
  it('serves help to a valid session, private and with the security headers', async () => {
    const response = await get('/help/staff/cases.html', { Cookie: cookie });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Cases help');
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(response.headers.get('Vary')).toBe('Cookie');
    for (const [name, value] of Object.entries(WEB_SECURITY_HEADERS)) {
      expect(response.headers.get(name)).toBe(value);
    }
  });

  it('serves the help index for /help/ and redirects /help to /help/', async () => {
    const index = await get('/help/', { Cookie: cookie });
    expect(await index.text()).toContain('Help home');
    const bare = await get('/help', { Cookie: cookie });
    expect(bare.status).toBe(308);
    expect(bare.headers.get('Location')).toBe('/help/');
  });

  it('sends a signed-out visitor to sign-in with a return path and serves nothing', async () => {
    const response = await get('/help/staff/cases.html?x=1');
    expect(response.status).toBe(303);
    expect(response.headers.get('Location')).toBe(
      '/?returnTo=%2Fhelp%2Fstaff%2Fcases.html%3Fx%3D1',
    );
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(await response.text()).toBe('');
  });

  it('treats a forged cookie as signed out', async () => {
    const response = await get('/help/', { Cookie: '__Host-taxdesk_session=forged' });
    expect(response.status).toBe(303);
  });

  it('returns no guide content for an unpublished page, signed in or not', async () => {
    const signedOut = await get('/help/internal/draft.html');
    expect(signedOut.status).toBe(303);
    const signedIn = await get('/help/internal/draft.html', { Cookie: cookie });
    expect(signedIn.status).toBe(404);
    expect(await signedIn.text()).toBe('Help page not found.');
  });

  it('cannot read outside help through the help path', async () => {
    const response = await get('/help/..%2fassets%2fapp-abc123.js', { Cookie: cookie });
    expect(await response.text()).not.toContain('console.log');
  });

  it('fails closed with 503 when the session check cannot be answered', async () => {
    const broken = createApp({
      dependencyFactory: () => Promise.reject(new Error('database down')),
      clock: harness.now,
    });
    registerWebRoutes(broken, { distDir: dist });
    const response = await broken.request(
      'http://taxdesk.test/help/',
      { headers: { Cookie: cookie } },
      ENV,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(await response.text()).not.toContain('Help home');
  });

  it('leaves paths that only start with "help" to the app shell', async () => {
    const response = await get('/helpful');
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<title>shell</title>');
  });
});
