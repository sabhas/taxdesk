import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestHarness, seedFirm } from '../testing/harness.js';
import { loadServerConfig } from './config.js';
import { startServer, type RunningServer } from './server.js';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    await cleanup.pop()?.();
  }
  vi.restoreAllMocks();
});

async function boot(
  extra: Record<string, string> = {},
  overrides: Partial<Parameters<typeof startServer>[0]> = {},
) {
  const dist = mkdtempSync(join(tmpdir(), 'taxdesk-srv-'));
  writeFileSync(join(dist, 'index.html'), '<title>shell</title>');
  cleanup.push(() => {
    rmSync(dist, { recursive: true, force: true });
  });
  const harness = createTestHarness();
  await seedFirm(harness);
  const closeDatabase = vi.fn().mockResolvedValue(undefined);
  const config = loadServerConfig({
    ENVIRONMENT: 'development',
    RELEASE_VERSION: 'test',
    DATABASE_URL: 'postgres://u:p@localhost:5432/unused_test',
    PORT: '0',
    WEB_DIST_DIR: dist,
    SHUTDOWN_TIMEOUT_MS: '2000',
    ...extra,
  });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const running: RunningServer = await startServer({
    config,
    dependencyFactory: () => Promise.resolve(harness.dependencies),
    closeDatabase,
    scheduler: false,
    clock: harness.now,
    ...overrides,
  });
  cleanup.push(() => running.shutdown());
  return { running, closeDatabase, base: `http://127.0.0.1:${String(running.port)}` };
}

describe('Node server', () => {
  it('serves /health, the API, and the web shell from one origin', async () => {
    const { base } = await boot();

    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get('Content-Security-Policy')).toContain("default-src 'none'");

    const shell = await fetch(`${base}/cases`);
    expect(await shell.text()).toContain('<title>shell</title>');
    expect(shell.headers.get('Content-Security-Policy')).toContain("default-src 'self'");

    const api = await fetch(`${base}/api/v1/auth/session`);
    expect(api.status).toBe(401);
  });

  it('accepts a browser mutation from the HTTPS public origin behind a TLS-terminating proxy', async () => {
    const { running } = await boot({ APP_PUBLIC_URL: 'https://firm.example' });
    // fetch() cannot set Host, and the proxy forwards the public host name.
    const post = (origin: string) =>
      new Promise<number>((resolve, reject) => {
        const body = JSON.stringify({ username: 'nobody', password: 'wrong' });
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port: running.port,
            path: '/api/v1/auth/login',
            method: 'POST',
            headers: {
              Host: 'firm.example',
              Origin: origin,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
              'X-Request-Id': 'req-proxy-origin',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => {
              resolve(res.statusCode ?? 0);
            });
          },
        );
        req.on('error', reject);
        req.end(body);
      });

    // Reaches the login handler (generic failure), not the origin check.
    await expect(post('https://firm.example')).resolves.toBe(401);
    await expect(post('https://evil.example')).resolves.toBe(403);
  });

  it('logs one structured line per request without the query string', async () => {
    const { base } = await boot();
    const log = vi.mocked(console.log);
    log.mockClear();
    await fetch(`${base}/health?token=super-secret`, {
      headers: { 'X-Request-Id': 'req-access-1' },
    });

    const lines = log.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('http.request'));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
      event: 'http.request',
      method: 'GET',
      path: '/health',
      status: 200,
      requestId: 'req-access-1',
    });
    expect(lines[0]).not.toContain('super-secret');
  });

  it('uses the socket address for the throttle when no proxy header is configured', async () => {
    const { base } = await boot();
    // Forged headers neither help nor break the request.
    const response = await fetch(`${base}/api/v1/auth/session`, {
      headers: { 'X-Forwarded-For': '203.0.113.1' },
    });
    expect(response.status).toBe(401);
  });

  it('finishes an in-flight request on shutdown, then refuses new connections and closes the pool', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = createTestHarness();
    await seedFirm(harness);
    let entered: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const { running, closeDatabase, base } = await boot(
      {},
      {
        dependencyFactory: async () => {
          entered();
          await gate;
          return harness.dependencies;
        },
      },
    );

    const inFlight = fetch(`${base}/api/v1/auth/session`);
    await started;
    const shutdown = running.shutdown();
    // The pool stays open while a request is still being served.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closeDatabase).not.toHaveBeenCalled();

    release();
    const response = await inFlight;
    expect(response.status).toBe(401);
    await shutdown;
    expect(closeDatabase).toHaveBeenCalledOnce();

    await expect(fetch(`${base}/health`)).rejects.toThrow();
  });

  it('shutdown is idempotent', async () => {
    const { running, closeDatabase } = await boot();
    await Promise.all([running.shutdown(), running.shutdown()]);
    await running.shutdown();
    expect(closeDatabase).toHaveBeenCalledOnce();
  });

  it('closes idle keep-alive connections so shutdown does not hang', async () => {
    const { running, base } = await boot();
    const url = new URL(`${base}/health`);
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        {
          host: url.hostname,
          port: url.port,
          path: url.pathname,
          headers: { Connection: 'keep-alive' },
        },
        (res) => {
          res.resume();
          res.on('end', resolve);
        },
      );
      req.on('error', reject);
      req.end();
    });
    const started = Date.now();
    await running.shutdown();
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('refuses to start when the web build is missing', async () => {
    const config = loadServerConfig({
      ENVIRONMENT: 'production',
      RELEASE_VERSION: 't',
      DATABASE_URL: 'postgres://u:p@localhost/x',
      WEB_DIST_DIR: join(tmpdir(), 'taxdesk-does-not-exist'),
      PORT: '0',
    });
    const harness = createTestHarness();
    await expect(
      startServer({
        config,
        dependencyFactory: () => Promise.resolve(harness.dependencies),
        scheduler: false,
      }),
    ).rejects.toThrow('WEB_DIST_DIR does not exist');
  });
});
