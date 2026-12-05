import { join } from 'node:path';
import { evaluateBackupManifest } from '../backup.js';
import { migrationManifestPath, type OpsDependencies } from '../ops-cli.js';
import { backupsDir, readRecord, stateDir, type JobFileSystem } from './backup-job.js';
import { settingValue, validateSettings, type Env, type SettingConsumer } from './settings.js';

/**
 * `taxdesk doctor` and the backup service's monitor (TD-010, TD-012) share
 * these checks: version, configuration, migration status, disk space,
 * certificate expiry and the last backup. Every detail line is built from
 * counts, dates and setting names, never from a setting's value.
 */

export type CheckStatus = 'ok' | 'warn' | 'fail';

export interface DoctorCheck {
  readonly id: string;
  readonly status: CheckStatus;
  readonly detail: string;
}

export interface DiskUsage {
  readonly totalBytes: number;
  readonly freeBytes: number;
}

export interface CheckDependencies {
  readonly env: Env;
  readonly now: () => Date;
  readonly fs: JobFileSystem;
  readonly ops: Pick<OpsDependencies, 'withDatabase' | 'repositoryRoot'>;
  readonly diskUsage: (path: string) => Promise<DiskUsage>;
  /** Connects with TLS and returns the leaf certificate's expiry. */
  readonly certificateExpiry: (host: string, port: number, servername: string) => Promise<Date>;
}

const GIB = 1024 ** 3;

function numberSetting(env: Env, name: string, fallback: number): number {
  const value = Number(env[name]?.trim() ?? '');
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function versionCheck(env: Env): DoctorCheck {
  const version = env['RELEASE_VERSION']?.trim() ?? '';
  return {
    id: 'VERSION',
    status: version === '' ? 'warn' : 'ok',
    detail: version === '' ? 'The image does not record a release version.' : `Release ${version}.`,
  };
}

/**
 * Validates the settings this container received. Since TD-015 each container
 * receives only its own settings, so the backup service checks the backup
 * settings and `app-check` the app's; with no consumer every setting is
 * checked (the whole env file, as `render-env` writes it).
 */
export function configurationCheck(
  env: Env,
  consumer?: SettingConsumer,
  id = 'CONFIGURATION',
): DoctorCheck {
  const problems = validateSettings(env, consumer);
  const scope =
    consumer === undefined
      ? 'in the env file'
      : `the ${consumer === 'app' ? 'app' : 'backup service'} receives`;
  return problems.length === 0
    ? {
        id,
        status: 'ok',
        detail: `Every setting ${scope} is present and valid.`,
      }
    : {
        id,
        status: 'fail',
        detail: problems.map((problem) => `${problem.name} ${problem.problem}`).join('; '),
      };
}

export function evaluateMigrations(
  committed: readonly { name: string; checksum: string }[],
  applied: readonly { name: string; checksum: string }[],
): DoctorCheck {
  const ledger = new Map(applied.map((row) => [row.name, row.checksum]));
  const known = new Set(committed.map((row) => row.name));
  const pending = committed.filter((row) => !ledger.has(row.name));
  const changed = committed.filter(
    (row) => ledger.has(row.name) && ledger.get(row.name) !== row.checksum,
  );
  const unknown = applied.filter((row) => !known.has(row.name));
  if (changed.length > 0) {
    return {
      id: 'MIGRATIONS',
      status: 'fail',
      detail: `${String(changed.length)} applied migration(s) differ from this release, first ${changed[0]?.name ?? ''}.`,
    };
  }
  if (unknown.length > 0) {
    return {
      id: 'MIGRATIONS',
      status: 'fail',
      detail: `The database has ${String(unknown.length)} migration(s) this release does not know (first ${unknown[0]?.name ?? ''}): it was migrated by a newer release. Run taxdesk rollback or upgrade.`,
    };
  }
  if (pending.length > 0) {
    return {
      id: 'MIGRATIONS',
      status: 'fail',
      detail: `${String(applied.length)} applied, ${String(pending.length)} pending (first ${pending[0]?.name ?? ''}).`,
    };
  }
  return {
    id: 'MIGRATIONS',
    status: 'ok',
    detail: `${String(applied.length)} applied, 0 pending; head ${applied.at(-1)?.name ?? 'none'}.`,
  };
}

export async function migrationsCheck(deps: CheckDependencies): Promise<DoctorCheck> {
  let committed: { name: string; checksum: string }[];
  try {
    committed = (
      JSON.parse(
        (
          await deps.fs.readFile(
            migrationManifestPath({ env: deps.env, repositoryRoot: deps.ops.repositoryRoot }),
          )
        ).toString('utf8'),
      ) as { migrations: { name: string; checksum: string }[] }
    ).migrations;
  } catch {
    return {
      id: 'MIGRATIONS',
      status: 'fail',
      detail: 'The image has no readable migration manifest.',
    };
  }
  const url = deps.env['DATABASE_URL'] ?? '';
  if (url === '') {
    return { id: 'MIGRATIONS', status: 'fail', detail: 'DATABASE_URL is not set.' };
  }
  try {
    const applied = await deps.ops.withDatabase(url, async (query) => {
      const [exists] = await query("SELECT to_regclass('taxdesk_migration_ledger')::text AS name");
      if (exists?.['name'] == null) return [];
      return (await query('SELECT name, checksum FROM taxdesk_migration_ledger ORDER BY name')).map(
        (row) => ({ name: String(row['name']), checksum: String(row['checksum']) }),
      );
    });
    return evaluateMigrations(committed, applied);
  } catch {
    return { id: 'MIGRATIONS', status: 'fail', detail: 'The database did not answer.' };
  }
}

export function evaluateDisk(usage: DiskUsage, minFreePercent: number): DoctorCheck {
  const percent = usage.totalBytes === 0 ? 0 : (usage.freeBytes / usage.totalBytes) * 100;
  const detail = `${(usage.freeBytes / GIB).toFixed(1)} GiB free of ${(usage.totalBytes / GIB).toFixed(1)} GiB (${percent.toFixed(0)}%); alert below ${String(minFreePercent)}% or 2 GiB.`;
  if (percent < minFreePercent || usage.freeBytes < 2 * GIB) {
    return { id: 'DISK_SPACE', status: 'fail', detail };
  }
  return { id: 'DISK_SPACE', status: percent < minFreePercent * 1.5 ? 'warn' : 'ok', detail };
}

export async function diskCheck(deps: CheckDependencies): Promise<DoctorCheck> {
  try {
    return evaluateDisk(
      await deps.diskUsage(stateDir(deps.env)),
      numberSetting(deps.env, 'ALERT_DISK_MIN_FREE_PERCENT', 15),
    );
  } catch {
    return { id: 'DISK_SPACE', status: 'fail', detail: 'Disk usage could not be read.' };
  }
}

export function evaluateCertificate(expiresAt: Date, now: Date, minDays: number): DoctorCheck {
  const days = (expiresAt.getTime() - now.getTime()) / 86_400_000;
  const detail = `The certificate expires ${expiresAt.toISOString()} (${days.toFixed(0)} days); alert below ${String(minDays)} days.`;
  if (days < minDays) return { id: 'CERTIFICATE', status: 'fail', detail };
  return { id: 'CERTIFICATE', status: days < minDays + 7 ? 'warn' : 'ok', detail };
}

/** `host:port`, default the Caddy container on the Compose network. */
export function tlsCheckAddress(env: Env): { host: string; port: number } {
  const configured = env['TAXDESK_TLS_CHECK_ADDRESS']?.trim() ?? '';
  const value = configured === '' ? 'caddy:443' : configured;
  const index = value.lastIndexOf(':');
  const port = index < 0 ? 443 : Number(value.slice(index + 1));
  return {
    host: index < 0 ? value : value.slice(0, index),
    port: Number.isInteger(port) && port > 0 ? port : 443,
  };
}

export async function certificateCheck(deps: CheckDependencies): Promise<DoctorCheck> {
  const domain = settingValue(deps.env, 'TAXDESK_DOMAIN');
  const { host, port } = tlsCheckAddress(deps.env);
  try {
    const expiresAt = await deps.certificateExpiry(host, port, domain);
    return evaluateCertificate(
      expiresAt,
      deps.now(),
      numberSetting(deps.env, 'ALERT_CERT_MIN_DAYS', 14),
    );
  } catch {
    return {
      id: 'CERTIFICATE',
      status: 'fail',
      detail: `No certificate was served for ${domain} by the edge (${host}:${String(port)}).`,
    };
  }
}

export async function lastBackupCheck(deps: CheckDependencies): Promise<DoctorCheck> {
  const root = backupsDir(deps.env);
  const latest = await readRecord(deps.fs, join(root, 'latest.json'));
  const success = await readRecord(deps.fs, join(root, 'last-success.json'));
  const maxAgeHours = numberSetting(deps.env, 'BACKUP_MAX_AGE_HOURS', 30);
  if (success?.manifest == null) {
    return {
      id: 'LAST_BACKUP',
      status: 'fail',
      detail:
        latest === null
          ? 'No backup has run on this install.'
          : `No backup has succeeded; the latest attempt ${latest.id} failed at ${latest.failedStage ?? 'unknown'} (${latest.failureCode ?? 'UNKNOWN'}).`,
    };
  }
  const result = evaluateBackupManifest(success.manifest, {
    now: deps.now(),
    maxAgeHours,
    minRetentionDays: 35,
  });
  const ageHours = (deps.now().getTime() - new Date(success.finishedAt).getTime()) / 3_600_000;
  const summary = `Last uploaded backup ${success.id} finished ${ageHours.toFixed(1)} hours ago (${success.reason}), ${String(success.manifest.artifact?.sizeBytes ?? 0)} bytes, source ${success.manifest.source.migrationHead ?? 'unknown'}.`;
  if (latest !== null && latest.status === 'failed' && latest.startedAt > success.startedAt) {
    return {
      id: 'LAST_BACKUP',
      status: 'fail',
      detail: `The latest backup ${latest.id} failed at ${latest.failedStage ?? 'unknown'} (${latest.failureCode ?? 'UNKNOWN'}). ${summary}`,
    };
  }
  if (!result.ok) {
    return {
      id: 'LAST_BACKUP',
      status: 'fail',
      detail: `${summary} Failed: ${result.failed.join(', ')} (limit ${String(maxAgeHours)} hours, retention at least 35 days).`,
    };
  }
  return { id: 'LAST_BACKUP', status: 'ok', detail: summary };
}

/** Every check, in report order. Never throws. */
export async function runChecks(deps: CheckDependencies): Promise<DoctorCheck[]> {
  return [
    versionCheck(deps.env),
    configurationCheck(deps.env, 'backup'),
    await migrationsCheck(deps),
    await diskCheck(deps),
    await certificateCheck(deps),
    await lastBackupCheck(deps),
  ];
}

export function formatChecks(checks: readonly DoctorCheck[]): string[] {
  const width = Math.max(...checks.map((check) => check.id.length));
  return checks.map(
    (check) =>
      `${check.status.toUpperCase().padEnd(4)}  ${check.id.padEnd(width)}  ${check.detail}`,
  );
}
