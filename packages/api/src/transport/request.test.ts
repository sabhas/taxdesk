import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { ApiBindings } from '../config.js';
import type { AppEnv } from '../types.js';
import { clientIp, effectiveRequestUrl } from './request.js';

function probe(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.get('/ip', (c) => c.json({ ip: clientIp(c) ?? null }));
  app.get('/origin', (c) => c.json({ origin: effectiveRequestUrl(c).origin }));
  return app;
}

async function ip(env: Partial<ApiBindings>, headers: Record<string, string>): Promise<unknown> {
  const response = await probe().request(
    '/ip',
    { headers },
    { ENVIRONMENT: 'development', RELEASE_VERSION: 't', ...env },
  );
  return ((await response.json()) as { ip: unknown }).ip;
}

describe('clientIp', () => {
  it('reads only the configured proxy header', async () => {
    await expect(
      ip({ CLIENT_IP_HEADER: 'X-Client-IP' }, { 'X-Client-IP': '203.0.113.9' }),
    ).resolves.toBe('203.0.113.9');
  });

  it.each([
    ['X-Forwarded-For', '198.51.100.1'],
    ['CF-Connecting-IP', '198.51.100.2'],
    ['X-Real-IP', '198.51.100.3'],
    ['Forwarded', 'for=198.51.100.4'],
  ])('ignores %s when a proxy header is configured', async (name, value) => {
    await expect(ip({ CLIENT_IP_HEADER: 'X-Client-IP' }, { [name]: value })).resolves.toBeNull();
  });

  it('ignores forwarded-address headers and uses the socket address when no header is configured', async () => {
    await expect(
      ip({ REMOTE_ADDRESS: '192.0.2.10' }, { 'X-Forwarded-For': '198.51.100.1' }),
    ).resolves.toBe('192.0.2.10');
    await expect(ip({}, { 'X-Forwarded-For': '198.51.100.1' })).resolves.toBeNull();
  });

  it('prefers the configured header over the socket address', async () => {
    await expect(
      ip(
        { CLIENT_IP_HEADER: 'CF-Connecting-IP', REMOTE_ADDRESS: '172.18.0.2' },
        { 'CF-Connecting-IP': '2001:db8::1' },
      ),
    ).resolves.toBe('2001:db8::1');
  });

  it.each(['not an ip', '1.2.3.4, 5.6.7.8', 'x'.repeat(65), ''])(
    'rejects a malformed value %j',
    async (value) => {
      await expect(
        ip({ CLIENT_IP_HEADER: 'X-Client-IP' }, { 'X-Client-IP': value }),
      ).resolves.toBeNull();
    },
  );
});

describe('effectiveRequestUrl', () => {
  async function origin(env: Partial<ApiBindings>, url: string): Promise<string> {
    const response = await probe().request(
      url,
      {},
      { ENVIRONMENT: 'development', RELEASE_VERSION: 't', ...env },
    );
    return ((await response.json()) as { origin: string }).origin;
  }

  it('takes the HTTPS scheme from an HTTPS public URL behind a TLS proxy', async () => {
    await expect(
      origin({ APP_PUBLIC_URL: 'https://firm.example' }, 'http://firm.example/origin'),
    ).resolves.toBe('https://firm.example');
  });

  it('leaves an HTTP deployment unchanged', async () => {
    await expect(
      origin({ APP_PUBLIC_URL: 'http://localhost:5173' }, 'http://localhost:8787/origin'),
    ).resolves.toBe('http://localhost:8787');
    await expect(origin({}, 'http://localhost:8787/origin')).resolves.toBe('http://localhost:8787');
  });
});
