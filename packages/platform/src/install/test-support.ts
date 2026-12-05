import { dirname } from 'node:path';
import type { OpsDependencies } from '../ops-cli.js';
import type { QueryFn } from '../recovery.js';
import type { JobDependencies, JobFileSystem } from './backup-job.js';
import type { FetchFn } from './s3.js';

/**
 * Test doubles for the installer modules: an in-memory file system, a fake
 * PostgreSQL that answers the export and snapshot queries, and a fake S3
 * target. Used by the install tests only; nothing here runs in the image.
 */

export function memoryFs(initial: Record<string, string | Buffer> = {}): JobFileSystem & {
  files: Map<string, Buffer>;
} {
  const files = new Map<string, Buffer>(
    Object.entries(initial).map(([path, data]) => [path, Buffer.from(data)]),
  );
  const dirs = new Set<string>();
  return {
    files,
    readFile: (path) => {
      const data = files.get(path);
      return data === undefined
        ? Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
        : Promise.resolve(data);
    },
    writeFile: (path, data) => {
      files.set(path, Buffer.from(data));
      dirs.add(dirname(path));
      return Promise.resolve();
    },
    mkdir: (path) => {
      dirs.add(path);
      return Promise.resolve();
    },
    readdir: (path) => {
      const prefix = `${path}/`;
      const names = new Set<string>();
      for (const key of [...files.keys(), ...dirs]) {
        if (key.startsWith(prefix)) names.add(key.slice(prefix.length).split('/')[0] ?? '');
      }
      return Promise.resolve([...names].filter((name) => name !== ''));
    },
    rm: (path) => {
      for (const key of [...files.keys()]) {
        if (key === path || key.startsWith(`${path}/`)) files.delete(key);
      }
      for (const dir of [...dirs]) {
        if (dir === path || dir.startsWith(`${path}/`)) dirs.delete(dir);
      }
      return Promise.resolve();
    },
    exists: (path) => Promise.resolve(files.has(path) || dirs.has(path)),
  };
}

/** Answers every query the export, snapshot and doctor run. */
export function fakeQuery(
  overrides: { failVersion?: boolean } = {},
): QueryFn & { statements: string[] } {
  const statements: string[] = [];
  const fn = (sql: string): Promise<readonly Record<string, unknown>[]> => {
    statements.push(sql);
    if (sql.includes('server_version_num')) {
      return overrides.failVersion === true
        ? Promise.reject(new Error('connection refused'))
        : Promise.resolve([{ v: 170012 }]);
    }
    if (sql.includes('max(name) AS head'))
      return Promise.resolve([{ head: '0002_second.sql', n: 2 }]);
    if (sql.includes('to_regclass')) return Promise.resolve([{ name: 'x' }]);
    if (sql.includes('FROM taxdesk_migration_ledger ORDER BY name')) {
      return Promise.resolve([
        { name: '0001_first.sql', checksum: 'a'.repeat(64) },
        { name: '0002_second.sql', checksum: 'b'.repeat(64) },
      ]);
    }
    if (sql.includes('count(*)::bigint AS n FROM')) return Promise.resolve([{ n: 3 }]);
    if (sql.includes('AS total'))
      return Promise.resolve([{ total: 100, outstanding: 40, payments: 60, reversals: 0 }]);
    if (sql.includes('current_status_kind')) return Promise.resolve([{ kind: 'open', n: 2 }]);
    if (sql.includes('AS firm')) {
      return Promise.resolve([
        { firm: true, admins: 1, orphans: 0, case_mismatches: 0, balance_mismatches: 0 },
      ]);
    }
    if (sql.includes('key_version')) return Promise.resolve([{ key_version: 1 }]);
    return Promise.resolve([]);
  };
  return Object.assign(fn, { statements });
}

export const COMMITTED_MANIFEST = JSON.stringify({
  migrations: [
    { name: '0001_first.sql', checksum: 'a'.repeat(64) },
    { name: '0002_second.sql', checksum: 'b'.repeat(64) },
  ],
});

export function fakeOps(
  query: QueryFn,
  fs: JobFileSystem,
  dump?: () => Promise<Buffer>,
): OpsDependencies {
  return {
    env: {},
    stdout: () => undefined,
    stderr: () => undefined,
    now: () => new Date(),
    dump: dump ?? (() => Promise.resolve(Buffer.from('PGDMP fake custom archive'))),
    withDatabase: async (_url, work) => await work(query),
    readFile: (path) => fs.readFile(path),
    writeFile: (path, data) => fs.writeFile(path, data),
    mkdir: (path) => fs.mkdir(path),
    repositoryRoot: '/repo',
  };
}

export interface FakeTarget {
  readonly objects: Map<string, Buffer>;
  readonly requests: { method: string; key: string }[];
  readonly fetch: FetchFn;
  failPuts: boolean;
}

/** An append-only S3 target: PUT to a new key works; overwrite → 412; DELETE → 403. */
export function fakeTarget(bucket = 'firm-backups'): FakeTarget {
  const target: FakeTarget = {
    objects: new Map(),
    requests: [],
    failPuts: false,
    fetch: (url, init) => {
      const path = decodeURIComponent(new URL(url).pathname).replace(`/${bucket}/`, '');
      const method = init.method ?? 'GET';
      target.requests.push({ method, key: path });
      if (method === 'PUT') {
        if (target.failPuts)
          return Promise.resolve(
            new Response('<Error><Code>InternalError</Code></Error>', { status: 500 }),
          );
        if (target.objects.has(path))
          return Promise.resolve(
            new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 }),
          );
        target.objects.set(path, Buffer.from(init.body as Uint8Array));
        return Promise.resolve(new Response('', { status: 200 }));
      }
      if (method === 'DELETE')
        return Promise.resolve(
          new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 }),
        );
      const data = target.objects.get(path);
      return Promise.resolve(
        data === undefined
          ? new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 })
          : new Response(new Uint8Array(data), { status: 200 }),
      );
    },
  };
  return target;
}

export const INSTALL_ENV: Record<string, string> = {
  ENVIRONMENT: 'production',
  RELEASE_VERSION: '1.2.3',
  TAXDESK_DOMAIN: 'taxdesk.firm.example',
  DATABASE_URL: 'postgres://taxdesk:db-password-value@postgres:5432/taxdesk?sslmode=disable',
  BACKUP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64url'),
  BACKUP_S3_ENDPOINT: 'http://minio:9000',
  BACKUP_S3_REGION: 'us-east-1',
  BACKUP_S3_BUCKET: 'firm-backups',
  BACKUP_S3_ACCESS_KEY_ID: 'uploader',
  BACKUP_S3_SECRET_ACCESS_KEY: 'uploader-secret-value',
  TAXDESK_IMAGE: 'ghcr.io/vendor/taxdesk:1.2.3',
  TAXDESK_IMAGE_REPOSITORY: 'ghcr.io/vendor/taxdesk',
  TAXDESK_RELEASE_REPO: 'vendor/taxdesk',
  ACME_EMAIL: 'ops@vendor.example',
  POSTGRES_PASSWORD: 'c'.repeat(64),
  APP_DATABASE_PASSWORD: 'd'.repeat(64),
  BACKUP_DATABASE_PASSWORD: 'e'.repeat(64),
  MFA_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64url'),
  CLIENT_DATA_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString('base64url'),
  CLIENT_IDENTIFIER_INDEX_KEY: Buffer.alloc(32, 3).toString('base64url'),
  STORAGE_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 4).toString('base64url'),
  TURNSTILE_SITE_KEY: 'site-key',
  TURNSTILE_SECRET_KEY: 'turnstile-secret-value',
  ONEDRIVE_CLIENT_ID: 'client-id',
  ALERT_CHANNEL: 'webhook',
  ALERT_WEBHOOK_URL: 'https://hooks.example.com/secret-path',
  TAXDESK_STATE_DIR: '/state',
  TAXDESK_MIGRATIONS_DIR: '/app/database/migrations',
};

export function jobDeps(options: {
  fs?: ReturnType<typeof memoryFs>;
  target?: FakeTarget;
  query?: QueryFn;
  now?: () => Date;
  env?: Record<string, string>;
  dump?: () => Promise<Buffer>;
  restored?: string[];
}): JobDependencies & { fs: ReturnType<typeof memoryFs> } {
  const fs = options.fs ?? memoryFs();
  const target = options.target ?? fakeTarget();
  let counter = 0;
  return {
    env: options.env ?? INSTALL_ENV,
    now: options.now ?? (() => new Date('2026-12-05T21:00:00Z')),
    fetch: target.fetch,
    fs,
    ops: fakeOps(options.query ?? fakeQuery(), fs, options.dump),
    pgRestore: (_env, database, file) => {
      options.restored?.push(`${database}:${file}`);
      return Promise.resolve();
    },
    random: () => {
      counter += 1;
      return counter.toString(16).padStart(6, '0');
    },
  };
}
