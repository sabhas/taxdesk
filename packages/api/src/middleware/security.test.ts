import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import {
  API_SECURITY_HEADERS,
  WEB_SECURITY_HEADERS,
  originCheckMiddleware,
  securityHeadersMiddleware,
} from './security.js';
import type { AppEnv } from '../types.js';
import { createTestHarness } from '../testing/harness.js';
import { AuthError } from '../domain/auth/errors.js';

function app(): Hono<AppEnv> {
  const hono = new Hono<AppEnv>();
  hono.use('*', securityHeadersMiddleware);
  hono.get('/api/v1/thing', (c) => c.json({}));
  hono.get('/health', (c) => c.json({}));
  hono.get('/cases', (c) => c.html('<p>shell</p>'));
  return hono;
}

const ENV = { ENVIRONMENT: 'development', RELEASE_VERSION: 't' } as const;

describe('security headers by path', () => {
  it.each(['/api/v1/thing', '/health'])('applies the API policy to %s', async (path) => {
    const response = await app().request(path, {}, ENV);
    for (const [name, value] of Object.entries(API_SECURITY_HEADERS)) {
      expect(response.headers.get(name)).toBe(value);
    }
  });

  it('applies every web header from the retired _headers rule to application routes', async () => {
    const response = await app().request('/cases', {}, ENV);
    expect(Object.keys(WEB_SECURITY_HEADERS).sort()).toEqual([
      'Content-Security-Policy',
      'Cross-Origin-Opener-Policy',
      'Permissions-Policy',
      'Referrer-Policy',
      'X-Content-Type-Options',
      'X-Frame-Options',
    ]);
    for (const [name, value] of Object.entries(WEB_SECURITY_HEADERS)) {
      expect(response.headers.get(name)).toBe(value);
    }
    expect(response.headers.get('Content-Security-Policy')).toContain(
      "script-src 'self' https://challenges.cloudflare.com",
    );
    expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(response.headers.get('X-Frame-Options')).toBe('DENY');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
  });

  it('adds HSTS for an HTTPS request and for an HTTPS public URL behind a proxy', async () => {
    const direct = await app().request('https://firm.example/cases', {}, ENV);
    expect(direct.headers.get('Strict-Transport-Security')).toContain('max-age=31536000');
    const proxied = await app().request(
      'http://firm.example/cases',
      {},
      { ...ENV, APP_PUBLIC_URL: 'https://firm.example' },
    );
    expect(proxied.headers.get('Strict-Transport-Security')).toContain('max-age=31536000');
    const plain = await app().request('http://localhost/cases', {}, ENV);
    expect(plain.headers.get('Strict-Transport-Security')).toBeNull();
  });
});

describe('origin check behind a TLS proxy', () => {
  it('accepts the browser origin when the public URL is HTTPS and the proxy forwards http', async () => {
    const harness = createTestHarness();
    const hono = new Hono<AppEnv>();
    hono.use('*', async (c, next) => {
      c.set('dependencies', harness.dependencies);
      await next();
    });
    hono.use('*', originCheckMiddleware);
    hono.post('/x', (c) => c.json({ ok: true }));
    hono.onError((error, c) =>
      error instanceof AuthError
        ? c.json({ code: error.code }, error.status as 403)
        : c.json({}, 500),
    );
    const env = { ...ENV, APP_PUBLIC_URL: 'https://firm.example' };

    const ok = await hono.request(
      'http://firm.example/x',
      { method: 'POST', headers: { Origin: 'https://firm.example' } },
      env,
    );
    expect(ok.status).toBe(200);
    const bad = await hono.request(
      'http://firm.example/x',
      { method: 'POST', headers: { Origin: 'https://evil.example' } },
      env,
    );
    expect(bad.status).toBe(403);
    expect((await bad.json<{ code: string }>()).code).toBe('ORIGIN_NOT_ALLOWED');
  });
});
