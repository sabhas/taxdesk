import { describe, expect, it } from 'vitest';
import type { DatabasePostureReport } from '../database-posture.js';
import { evaluateDatabasePosture, type DatabasePrivilegeRow } from '../database-posture.js';
import { settingsFor, parseEnvFile } from './settings.js';
import { INSTALL_ENV } from './test-support.js';
import {
  releaseVersion,
  runInstallCli,
  usage,
  type InstallCliDependencies,
  type InstallServices,
} from './taxdesk.js';

function capture(env: Record<string, string | undefined> = {}): {
  deps: InstallCliDependencies;
  out: string[];
  err: string[];
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    deps: {
      env,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    },
    out,
    err,
  };
}

describe('in-image installer CLI', () => {
  it('prints the release version', async () => {
    const { deps, out } = capture({ RELEASE_VERSION: '1.2.3' });
    await expect(runInstallCli(['version'], deps)).resolves.toBe(0);
    expect(out).toEqual(['1.2.3']);
  });

  it('reports an unknown version when the image has none', () => {
    expect(releaseVersion({})).toBe('unknown');
    expect(releaseVersion({ RELEASE_VERSION: '  ' })).toBe('unknown');
  });

  it('prints usage and exits 2 without a command', async () => {
    const { deps, out } = capture();
    await expect(runInstallCli([], deps)).resolves.toBe(2);
    expect(out.join('\n')).toContain('version');
  });

  it('prints usage and exits 0 for help', async () => {
    const { deps, out } = capture();
    await expect(runInstallCli(['--help'], deps)).resolves.toBe(0);
    expect(out[0]).toBe(usage());
  });

  it('rejects an unknown command, including inherited object keys', async () => {
    for (const name of ['nope', 'toString', '__proto__']) {
      const { deps, err } = capture();
      await expect(runInstallCli([name], deps)).resolves.toBe(2);
      expect(err[0]).toBe(`Unknown command: ${name}`);
    }
  });

  it('dispatches to a command from the table with its arguments', async () => {
    const seen: string[][] = [];
    const { deps } = capture();
    const code = await runInstallCli(['probe', 'a', 'b'], deps, {
      probe: {
        summary: 'test',
        run: (args) => {
          seen.push([...args]);
          return Promise.resolve(7);
        },
      },
    });
    expect(code).toBe(7);
    expect(seen).toEqual([['a', 'b']]);
  });
});

describe('installer commands', () => {
  const answers: Record<string, string> = {
    TAXDESK_INSTALL_TAXDESK_IMAGE: 'ghcr.io/vendor/taxdesk:1.2.3',
    TAXDESK_INSTALL_TAXDESK_IMAGE_REPOSITORY: 'ghcr.io/vendor/taxdesk',
    TAXDESK_INSTALL_TAXDESK_RELEASE_REPO: 'vendor/taxdesk',
    TAXDESK_INSTALL_TAXDESK_REGISTRY_TOKEN: 'pull-token-value-123',
    TAXDESK_INSTALL_TAXDESK_DOMAIN: 'taxdesk.firm.example',
    TAXDESK_INSTALL_ACME_EMAIL: 'ops@vendor.example',
    TAXDESK_INSTALL_TURNSTILE_SITE_KEY: 'site',
    TAXDESK_INSTALL_TURNSTILE_SECRET_KEY: 'turnstile-secret-value',
    TAXDESK_INSTALL_ONEDRIVE_CLIENT_ID: 'client',
    TAXDESK_INSTALL_BACKUP_S3_ENDPOINT: 'https://s3.example.com',
    TAXDESK_INSTALL_BACKUP_S3_BUCKET: 'firm-backups',
    TAXDESK_INSTALL_BACKUP_S3_ACCESS_KEY_ID: 'uploader',
    TAXDESK_INSTALL_BACKUP_S3_SECRET_ACCESS_KEY: 's3-secret-value',
    TAXDESK_INSTALL_ALERT_CHANNEL: 'webhook',
    TAXDESK_INSTALL_ALERT_WEBHOOK_URL: 'https://hooks.example.com/secret-path',
    // A typed key is ignored: the installer always generates keys.
    TAXDESK_INSTALL_MFA_ENCRYPTION_KEY: 'typed-key',
  };

  function withServices(env: Record<string, string>, files: Map<string, string>) {
    const { deps, out, err } = capture(env);
    const services = () =>
      ({
        exists: (path: string) => Promise.resolve(files.has(path)),
        writeNewFile: (path: string, text: string) => {
          files.set(path, text);
          return Promise.resolve();
        },
      }) as unknown as InstallServices;
    return { deps: { ...deps, services }, out, err };
  }

  it('render-env writes every generated key and prints none of the secrets', async () => {
    const files = new Map<string, string>();
    const { deps, out, err } = withServices(answers, files);
    await expect(
      runInstallCli(['render-env', '--out', '/install/taxdesk.env'], deps),
    ).resolves.toBe(0);
    const written = parseEnvFile(files.get('/install/taxdesk.env') ?? '');
    expect(written['MFA_ENCRYPTION_KEY']).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(written['TAXDESK_REGISTRY_TOKEN']).toBe('pull-token-value-123');
    const printed = [...out, ...err].join('\n');
    for (const name of [
      'MFA_ENCRYPTION_KEY',
      'BACKUP_ENCRYPTION_KEY',
      'POSTGRES_PASSWORD',
      'APP_DATABASE_PASSWORD',
      'BACKUP_DATABASE_PASSWORD',
      'TAXDESK_REGISTRY_TOKEN',
      'BACKUP_S3_SECRET_ACCESS_KEY',
      'TURNSTILE_SECRET_KEY',
      'ALERT_WEBHOOK_URL',
    ]) {
      expect(printed).not.toContain(written[name]);
    }
    const summary = JSON.parse(out[0] ?? '{}') as { ok: boolean; generated: string[] };
    expect(summary.ok).toBe(true);
    expect(summary.generated).toContain('BACKUP_ENCRYPTION_KEY');
  });

  it('render-env never replaces an existing env file', async () => {
    const files = new Map([['/install/taxdesk.env', 'KEEP=1\n']]);
    const { deps } = withServices(answers, files);
    await expect(
      runInstallCli(['render-env', '--out', '/install/taxdesk.env'], deps),
    ).resolves.toBe(1);
    expect(files.get('/install/taxdesk.env')).toBe('KEEP=1\n');
  });

  it('render-env lists missing answers by name and exits 2', async () => {
    const { deps, err } = withServices(
      { TAXDESK_INSTALL_TURNSTILE_SECRET_KEY: 'secret-typed-value' },
      new Map(),
    );
    await expect(runInstallCli(['render-env', '--out', '/x'], deps)).resolves.toBe(2);
    expect(err).toContain('TAXDESK_DOMAIN is required.');
    expect(err.join('\n')).not.toContain('secret-typed-value');
  });

  it('restore requires explicit confirmation', async () => {
    const { deps, err } = capture({});
    await expect(runInstallCli(['restore', '--backup', 'x'], deps)).resolves.toBe(2);
    expect(err[0]).toMatch(/--confirm-drop-database/u);
  });

  it('redacts secrets from an unexpected error', async () => {
    const { deps, out } = capture({ BACKUP_S3_SECRET_ACCESS_KEY: 'very-secret-value' });
    const code = await runInstallCli(['boom'], deps, {
      boom: { summary: '', run: () => Promise.reject(new Error('failed with very-secret-value')) },
    });
    expect(code).toBe(1);
    expect(out.join('\n')).not.toContain('very-secret-value');
  });
});

describe('app-check (TD-015)', () => {
  const APP_URL =
    'postgres://taxdesk_app:app-db-password-value@postgres:5432/taxdesk?sslmode=disable';
  /** Exactly what deploy/compose.yml gives the app container. */
  const APP_ENV: Record<string, string> = {
    ...Object.fromEntries(
      settingsFor('app')
        .map((spec) => [spec.name, INSTALL_ENV[spec.name]] as const)
        .filter((entry): entry is readonly [string, string] => entry[1] !== undefined),
    ),
    DATABASE_URL: APP_URL,
    DATABASE_TLS: 'disable',
  };

  function posture(overrides: Partial<DatabasePrivilegeRow> = {}): DatabasePostureReport {
    return evaluateDatabasePosture(
      {
        tls_in_use: false,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        rolbypassrls: false,
        owns_database: false,
        owns_objects: false,
        ...overrides,
      },
      APP_URL,
    );
  }

  function run(env: Record<string, string>, read: () => Promise<DatabasePostureReport>) {
    const out: string[] = [];
    const seen: string[] = [];
    const deps: InstallCliDependencies = {
      env,
      stdout: (line) => out.push(line),
      stderr: (line) => out.push(line),
      services: () =>
        ({
          databasePosture: (url: string) => {
            seen.push(url);
            return read();
          },
        }) as unknown as InstallServices,
    };
    return { result: runInstallCli(['app-check'], deps), out, seen };
  }

  it('passes for the app container an install starts', async () => {
    const { result, out, seen } = run(APP_ENV, () => Promise.resolve(posture()));
    await expect(result).resolves.toBe(0);
    expect(seen).toEqual([APP_URL]);
    expect(out.map((line) => line.slice(0, 24).trim())).toEqual([
      'OK    APP_CONFIGURATION',
      'OK    APP_SECRETS',
      'OK    APP_DATABASE_ROLE',
    ]);
    expect(out.join('\n')).not.toContain('app-db-password-value');
  });

  it.each([
    ['superuser', { rolsuper: true }],
    ['database owner', { owns_database: true }],
    ['owner of the tables', { owns_objects: true }],
  ] as const)('fails when the app signs in as a %s', async (_name, override) => {
    const { result, out } = run(APP_ENV, () => Promise.resolve(posture(override)));
    await expect(result).resolves.toBe(1);
    expect(out.find((line) => line.includes('APP_DATABASE_ROLE'))).toMatch(/^FAIL/u);
  });

  it.each([
    'BACKUP_ENCRYPTION_KEY',
    'BACKUP_S3_SECRET_ACCESS_KEY',
    'SMTP_PASSWORD',
    'ALERT_WEBHOOK_URL',
    'TAXDESK_REGISTRY_TOKEN',
    'POSTGRES_PASSWORD',
  ])('fails, naming it but not its value, when the app holds %s', async (name) => {
    const { result, out } = run({ ...APP_ENV, [name]: 'leaked-secret-value' }, () =>
      Promise.resolve(posture()),
    );
    await expect(result).resolves.toBe(1);
    const line = out.find((entry) => entry.includes('APP_SECRETS')) ?? '';
    expect(line).toMatch(/^FAIL/u);
    expect(line).toContain(name);
    expect(out.join('\n')).not.toContain('leaked-secret-value');
  });

  it('fails when the database does not answer or the app settings are wrong', async () => {
    const down = run(APP_ENV, () => Promise.reject(new Error('connect ECONNREFUSED')));
    await expect(down.result).resolves.toBe(1);
    expect(down.out.find((line) => line.includes('APP_DATABASE_ROLE'))).toMatch(/^FAIL/u);
    const bad = run({ ...APP_ENV, MFA_ENCRYPTION_KEY: 'short' }, () => Promise.resolve(posture()));
    await expect(bad.result).resolves.toBe(1);
    expect(bad.out.find((line) => line.includes('APP_CONFIGURATION'))).toMatch(
      /^FAIL.*MFA_ENCRYPTION_KEY/u,
    );
  });
});
