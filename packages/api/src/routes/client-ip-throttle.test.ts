import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createTestHarness, seedFirm } from '../testing/harness.js';
import { NETWORK_TURNSTILE_THRESHOLD } from '../domain/auth/login-throttle.js';

/**
 * TD-008: the login throttle's network bucket comes only from the one header
 * the trusted proxy sets. Forged forwarded-address headers cannot give a caller
 * a fresh bucket.
 */
describe('login throttle client address', () => {
  async function attempt(
    app: ReturnType<typeof createApp>,
    username: string,
    headers: Record<string, string>,
  ): Promise<string> {
    const response = await app.request(
      '/api/v1/auth/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Request-Id': `req-${username}`,
          ...headers,
        },
        body: JSON.stringify({ username, password: 'wrong password' }),
      },
      {
        ENVIRONMENT: 'development',
        RELEASE_VERSION: 't',
        CLIENT_IP_HEADER: 'X-Client-IP',
      },
    );
    const body = await response.json<{ status?: string; code?: string }>();
    return body.status ?? body.code ?? String(response.status);
  }

  it('still counts failures from one real address when every request forges other headers', async () => {
    const harness = createTestHarness();
    await seedFirm(harness);
    const app = createApp({
      dependencyFactory: () => Promise.resolve(harness.dependencies),
      clock: harness.now,
    });

    for (let index = 0; index < NETWORK_TURNSTILE_THRESHOLD; index += 1) {
      await attempt(app, `forger-${String(index)}`, {
        'X-Client-IP': '203.0.113.50',
        'X-Forwarded-For': `198.51.100.${String(index + 1)}`,
        'CF-Connecting-IP': `198.51.100.${String(index + 100)}`,
        'X-Real-IP': `198.51.100.${String(index + 150)}`,
      });
    }

    // Reaching the network threshold asks for Turnstile, which a forged address
    // would have avoided by landing in a fresh bucket each time.
    await expect(
      attempt(app, 'forger-next', {
        'X-Client-IP': '203.0.113.50',
        'X-Forwarded-For': '198.51.100.250',
      }),
    ).resolves.toBe('turnstile_required');
    // A different real address is unaffected.
    await expect(attempt(app, 'someone-else', { 'X-Client-IP': '203.0.113.51' })).resolves.not.toBe(
      'turnstile_required',
    );
  });
});
