import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DirectoryMigrationSource,
  createPostgresExecutor,
  runMigrations,
} from '@taxdesk/database/migrations';
import { loadServerConfig } from './config.js';
import { startServer, type RunningServer } from './server.js';
import { applicationRoleConnectionString } from '../testing/database-roles.js';

/**
 * TD-008: the Node server against a real PostgreSQL database, through its one
 * shared pool. Runs in its own schema of a disposable `_test` database.
 */
const baseConnectionString =
  process.env['TAXDESK_API_TEST_DATABASE_URL'] ??
  process.env['TAXDESK_MIGRATIONS_TEST_DATABASE_URL'];
const SCHEMA = 'taxdesk_node_server_it';
const migrationsDirectory = fileURLToPath(
  new URL('../../../database/migrations/', import.meta.url),
);
const describeWithDatabase = baseConnectionString === undefined ? describe.skip : describe;

describeWithDatabase('Node server against PostgreSQL', () => {
  let running: RunningServer;
  let dist: string;
  let base: string;

  beforeAll(async () => {
    const name = new URL(baseConnectionString!).pathname.replace(/^\//u, '');
    if (!name.endsWith('_test')) {
      throw new Error(`Refusing to run against "${name}": the name must end with "_test".`);
    }
    const url = new URL(baseConnectionString!);
    url.searchParams.set('search_path', SCHEMA);
    const admin = createPostgresExecutor(baseConnectionString!);
    await admin.execute(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.execute(`CREATE SCHEMA ${SCHEMA}`);
    await admin.close();
    const migrations = createPostgresExecutor(url.toString());
    await runMigrations({
      executor: migrations,
      source: new DirectoryMigrationSource(migrationsDirectory),
    });
    await migrations.close();
    // TD-015: the server connects as the application role, as on an install.
    const applicationUrl = await applicationRoleConnectionString(baseConnectionString!, SCHEMA);

    dist = mkdtempSync(join(tmpdir(), 'taxdesk-it-'));
    writeFileSync(join(dist, 'index.html'), '<title>shell</title>');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const config = loadServerConfig({
      ENVIRONMENT: 'development',
      RELEASE_VERSION: 'it',
      DATABASE_URL: applicationUrl,
      DATABASE_TLS: /[?&]sslmode=disable/u.test(baseConnectionString!) ? 'disable' : 'require',
      DATABASE_POOL_MAX: '4',
      PORT: '0',
      WEB_DIST_DIR: dist,
    });
    running = await startServer({ config, scheduler: false });
    base = `http://127.0.0.1:${String(running.port)}`;
  });

  afterAll(async () => {
    await running.shutdown();
    rmSync(dist, { recursive: true, force: true });
    const admin = createPostgresExecutor(baseConnectionString!);
    await admin.execute(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.close();
    vi.restoreAllMocks();
  });

  it('serves many concurrent database-backed requests through the shared pool', async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        fetch(`${base}/api/v1/auth/login`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Request-Id': `it-login-${String(index)}`,
          },
          body: JSON.stringify({ username: `nobody-${String(index)}`, password: 'wrong password' }),
        }),
      ),
    );
    expect(responses.map((response) => response.status)).toEqual(Array(20).fill(401));
  });

  it('serves the web shell and /health from the same process', async () => {
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect(await (await fetch(`${base}/clients`)).text()).toContain('<title>shell</title>');
  });
});
