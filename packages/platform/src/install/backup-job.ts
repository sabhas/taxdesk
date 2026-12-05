import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import {
  BackupManifestSchema,
  backupStamp,
  decryptBackup,
  evaluateBackupManifest,
  libpqEnvironment,
  parseBackupKey,
  type BackupManifest,
} from '../backup.js';
import { runOpsCli, type OpsDependencies } from '../ops-cli.js';
import { RecoverySnapshotSchema, type RecoverySnapshot } from '../recovery.js';
import { createS3Client, S3Error, type FetchFn, type S3Client } from './s3.js';
import { redact, settingValue, type Env } from './settings.js';

/**
 * The install's backup job (ADR 0019, TD-012). It reuses the Epic 7 export
 * (`ops backup-export`: pg_dump, AES-256-GCM, manifest) and recovery snapshot,
 * then uploads the files to the install's S3-compatible target under a key
 * that is never reused. The target credential can only add objects, so
 * nothing is overwritten: there is no "latest" object in the bucket. The
 * latest record is kept on the state volume instead.
 *
 * State volume layout (`TAXDESK_STATE_DIR`, default `/var/lib/taxdesk`):
 *   backups/<id>/            export, manifest, recovery snapshot, record.json
 *   backups/latest.json      the newest attempt (succeeded or failed)
 *   backups/last-success.json the newest successful, uploaded backup
 *   alerts.json              alert dedupe state
 */

export const BACKUP_REASONS = ['scheduled', 'manual', 'pre-upgrade', 'install'] as const;
export type BackupReason = (typeof BACKUP_REASONS)[number];

const BACKUP_ID = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/u;

export const BackupRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().regex(BACKUP_ID),
    reason: z.enum(BACKUP_REASONS),
    startedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime(),
    status: z.enum(['succeeded', 'failed']),
    failedStage: z.enum(['snapshot', 'export', 'upload']).nullable(),
    failureCode: z.string().max(80).nullable(),
    manifest: BackupManifestSchema.nullable(),
    /** File names inside backups/<id>/. */
    files: z
      .object({
        artifact: z.string().nullable(),
        manifest: z.string().nullable(),
        snapshot: z.string().nullable(),
      })
      .strict(),
    /** Object keys on the target; null until uploaded. */
    target: z
      .object({
        bucket: z.string(),
        prefix: z.string(),
        artifactKey: z.string(),
        manifestKey: z.string(),
        snapshotKey: z.string().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();

export type BackupRecord = z.infer<typeof BackupRecordSchema>;

export interface JobFileSystem {
  readFile(path: string): Promise<Buffer>;
  writeFile(path: string, data: Buffer | string): Promise<void>;
  mkdir(path: string): Promise<void>;
  readdir(path: string): Promise<string[]>;
  rm(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

export interface JobDependencies {
  readonly env: Env;
  readonly now: () => Date;
  readonly fetch: FetchFn;
  readonly fs: JobFileSystem;
  readonly ops: OpsDependencies;
  /** Runs `pg_restore` into the named database with the libpq environment. */
  readonly pgRestore: (
    env: Record<string, string>,
    database: string,
    file: string,
  ) => Promise<void>;
  readonly random?: () => string;
}

export function stateDir(env: Env): string {
  const value = env['TAXDESK_STATE_DIR']?.trim();
  return value === undefined || value === '' ? '/var/lib/taxdesk' : value;
}

export function backupsDir(env: Env): string {
  return join(stateDir(env), 'backups');
}

export function newBackupId(
  at: Date,
  random = (): string => randomBytes(3).toString('hex'),
): string {
  return `${backupStamp(at)}-${random()}`;
}

export function isBackupId(value: string): boolean {
  return BACKUP_ID.test(value);
}

/** `<prefix>/<environment>/<id>/` — unique per backup, so no key is ever reused. */
export function targetFolder(env: Env, environment: string, id: string): string {
  return `${settingValue(env, 'BACKUP_S3_PREFIX')}/${environment}/${id}/`;
}

export function s3ClientFromEnv(
  env: Env,
  deps: { fetch: FetchFn; now: () => Date },
  credentials?: { accessKeyId: string; secretAccessKey: string },
): S3Client {
  return createS3Client(
    {
      endpoint: settingValue(env, 'BACKUP_S3_ENDPOINT'),
      region: settingValue(env, 'BACKUP_S3_REGION'),
      bucket: settingValue(env, 'BACKUP_S3_BUCKET'),
      accessKeyId: credentials?.accessKeyId ?? settingValue(env, 'BACKUP_S3_ACCESS_KEY_ID'),
      secretAccessKey:
        credentials?.secretAccessKey ?? settingValue(env, 'BACKUP_S3_SECRET_ACCESS_KEY'),
      pathStyle: settingValue(env, 'BACKUP_S3_PATH_STYLE') !== 'false',
    },
    deps,
  );
}

/** Runs one ops-cli command and returns its JSON report line. */
async function runOps(
  deps: JobDependencies,
  argv: string[],
): Promise<{ code: number; report: Record<string, unknown> | null }> {
  const lines: string[] = [];
  const code = await runOpsCli(argv, {
    ...deps.ops,
    env: deps.env,
    now: deps.now,
    stdout: (line) => lines.push(line),
    stderr: () => undefined,
  });
  let report: Record<string, unknown> | null = null;
  for (const line of lines) {
    try {
      report = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // Not a report line.
    }
  }
  return { code, report };
}

function failureCodeOf(error: unknown): string {
  if (error instanceof S3Error) return `S3_${String(error.status)}_${error.code}`.slice(0, 80);
  // fetch() rejects with a TypeError when the target cannot be reached.
  if (error instanceof TypeError) return 'TARGET_UNREACHABLE';
  return error instanceof Error ? error.name.slice(0, 80) : 'UNKNOWN';
}

async function writeJson(fs: JobFileSystem, path: string, value: unknown): Promise<void> {
  await fs.writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function readRecord(fs: JobFileSystem, path: string): Promise<BackupRecord | null> {
  if (!(await fs.exists(path))) return null;
  try {
    return BackupRecordSchema.parse(JSON.parse((await fs.readFile(path)).toString('utf8')));
  } catch {
    return null;
  }
}

/**
 * Runs the job: recovery snapshot, encrypted export, upload. Every outcome is
 * recorded in `latest.json`; only a fully uploaded backup becomes
 * `last-success.json`. Returns the record; the caller decides the exit code.
 */
export async function runBackupJob(
  deps: JobDependencies,
  reason: BackupReason,
): Promise<BackupRecord> {
  const { env, fs } = deps;
  const startedAt = deps.now();
  const id = newBackupId(startedAt, deps.random);
  const dir = join(backupsDir(env), id);
  await fs.mkdir(dir);
  const environment = settingValue(env, 'ENVIRONMENT') || 'production';
  const retentionDays = settingValue(env, 'BACKUP_RETENTION_DAYS') || '35';

  let record: BackupRecord = {
    schemaVersion: 1,
    id,
    reason,
    startedAt: startedAt.toISOString(),
    finishedAt: startedAt.toISOString(),
    status: 'failed',
    failedStage: null,
    failureCode: null,
    manifest: null,
    files: { artifact: null, manifest: null, snapshot: null },
    target: null,
  };
  const finish = async (patch: Partial<BackupRecord>): Promise<BackupRecord> => {
    record = BackupRecordSchema.parse({
      ...record,
      ...patch,
      finishedAt: deps.now().toISOString(),
    });
    await writeJson(fs, join(dir, 'record.json'), record);
    await writeJson(fs, join(backupsDir(env), 'latest.json'), record);
    if (record.status === 'succeeded') {
      await writeJson(fs, join(backupsDir(env), 'last-success.json'), record);
    }
    return record;
  };

  // 1. Recovery snapshot (counts and totals only): the restore-verify baseline.
  const snapshot = await runOps(deps, [
    'recovery-snapshot',
    '--out',
    join(dir, 'recovery-snapshot.json'),
  ]);
  if (snapshot.code !== 0) {
    return await finish({ failedStage: 'snapshot', failureCode: 'SNAPSHOT_FAILED' });
  }
  record = { ...record, files: { ...record.files, snapshot: 'recovery-snapshot.json' } };

  // 2. The Epic 7 export, unchanged.
  const bucket = settingValue(env, 'BACKUP_S3_BUCKET');
  const exported = await runOps(deps, [
    'backup-export',
    '--out',
    dir,
    '--environment',
    environment,
    '--retention-days',
    retentionDays,
    '--storage',
    `s3 bucket ${bucket}`.slice(0, 80),
  ]);
  const parsedManifest = BackupManifestSchema.safeParse(exported.report?.['manifest']);
  const manifest: BackupManifest | null = parsedManifest.success ? parsedManifest.data : null;
  const manifestFile =
    manifest === null
      ? null
      : (manifest.artifact?.fileName.replace(/\.dump\.enc$/u, '.manifest.json') ??
        `taxdesk-${environment}-${backupStamp(new Date(manifest.startedAt))}.manifest.json`);
  record = {
    ...record,
    manifest,
    files: {
      ...record.files,
      artifact: manifest?.artifact?.fileName ?? null,
      manifest: manifestFile,
    },
  };

  // 3. Upload under a fresh folder. Even a failed manifest is uploaded, so the
  // target itself shows the failure.
  const folder = targetFolder(env, environment, id);
  const client = s3ClientFromEnv(env, deps);
  const put = async (name: string, contentType: string): Promise<string> => {
    const key = `${folder}${name}`;
    await client.put(key, await fs.readFile(join(dir, name)), { contentType, ifNoneMatch: true });
    return key;
  };
  if (exported.code !== 0 || manifest?.status !== 'succeeded') {
    if (manifestFile !== null) {
      await put(manifestFile, 'application/json').catch(() => undefined);
    }
    return await finish({
      failedStage: 'export',
      failureCode: manifest?.failureCode ?? 'EXPORT_FAILED',
    });
  }
  try {
    const artifactKey = await put(manifest.artifact?.fileName ?? '', 'application/octet-stream');
    const snapshotKey = await put('recovery-snapshot.json', 'application/json');
    // The manifest goes last: its presence on the target means the backup is complete.
    const manifestKey = await put(manifestFile ?? '', 'application/json');
    return await finish({
      status: 'succeeded',
      target: {
        bucket,
        prefix: folder,
        artifactKey,
        manifestKey,
        snapshotKey,
      },
    });
  } catch (error) {
    return await finish({ failedStage: 'upload', failureCode: failureCodeOf(error) });
  }
}

/**
 * Keeps local copies of the newest few backups (the bucket keeps the rest).
 * Pre-upgrade backups are counted separately so a rollback always finds the
 * latest one on the server.
 */
export async function pruneLocalBackups(
  deps: Pick<JobDependencies, 'env' | 'fs'>,
  keep = { regular: 3, preUpgrade: 2 },
): Promise<string[]> {
  const root = backupsDir(deps.env);
  const ids = (await deps.fs.readdir(root)).filter(isBackupId).sort().reverse();
  const removed: string[] = [];
  let regular = 0;
  let preUpgrade = 0;
  for (const id of ids) {
    const record = await readRecord(deps.fs, join(root, id, 'record.json'));
    if (record?.reason === 'pre-upgrade' && record.status === 'succeeded') {
      preUpgrade += 1;
      if (preUpgrade <= keep.preUpgrade) continue;
    } else {
      regular += 1;
      if (regular <= keep.regular) continue;
    }
    await deps.fs.rm(join(root, id));
    removed.push(id);
  }
  return removed;
}

export class RestoreError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RestoreError';
  }
}

/** Database name from the URL; restricted so it is safe to quote in DDL. */
export function databaseName(url: string): string {
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//u, ''));
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(name)) {
    throw new RestoreError(
      'DATABASE_NAME_UNSUPPORTED',
      'The database name must be lower-case letters, digits and underscores.',
    );
  }
  return name;
}

/**
 * Downloads a backup folder from the target into `backups/<id>/` so it can be
 * restored like a local backup. Uses a read credential when one is given
 * (the install's own credential can only upload).
 */
export async function downloadBackup(
  deps: JobDependencies,
  manifestKey: string,
  credentials?: { accessKeyId: string; secretAccessKey: string },
): Promise<string> {
  const match = /^(.*\/)?(\d{8}T\d{6}Z-[0-9a-f]{6})\/([^/]+\.manifest\.json)$/u.exec(manifestKey);
  if (match === null) {
    throw new RestoreError(
      'OBJECT_KEY_INVALID',
      'Give the key of a backup manifest (…/<id>/taxdesk-….manifest.json).',
    );
  }
  const folder = `${match[1] ?? ''}${match[2] ?? ''}/`;
  const id = match[2] ?? '';
  const client = s3ClientFromEnv(deps.env, deps, credentials);
  const manifestBytes = await client.get(manifestKey);
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestBytes.toString('utf8')));
  if (manifest.status !== 'succeeded' || manifest.artifact === null) {
    throw new RestoreError('BACKUP_FAILED', 'That manifest records a failed export.');
  }
  const dir = join(backupsDir(deps.env), id);
  await deps.fs.mkdir(dir);
  const artifact = await client.get(`${folder}${manifest.artifact.fileName}`);
  let snapshotName: string | null = 'recovery-snapshot.json';
  try {
    await deps.fs.writeFile(join(dir, snapshotName), await client.get(`${folder}${snapshotName}`));
  } catch {
    snapshotName = null;
  }
  const manifestName = match[3] ?? '';
  await deps.fs.writeFile(join(dir, manifestName), manifestBytes);
  await deps.fs.writeFile(join(dir, manifest.artifact.fileName), artifact);
  const at = deps.now().toISOString();
  await writeJson(deps.fs, join(dir, 'record.json'), {
    schemaVersion: 1,
    id,
    reason: 'manual',
    startedAt: manifest.startedAt,
    finishedAt: at,
    status: 'succeeded',
    failedStage: null,
    failureCode: null,
    manifest,
    files: { artifact: manifest.artifact.fileName, manifest: manifestName, snapshot: snapshotName },
    target: {
      bucket: settingValue(deps.env, 'BACKUP_S3_BUCKET'),
      prefix: folder,
      artifactKey: `${folder}${manifest.artifact.fileName}`,
      manifestKey,
      snapshotKey: snapshotName === null ? null : `${folder}${snapshotName}`,
    },
  } satisfies BackupRecord);
  return id;
}

export interface RestoreResult {
  readonly id: string;
  readonly restoredAt: string;
  readonly verify: Record<string, unknown> | null;
  /** restore-verify checks that failed only because the source failed them too. */
  readonly acceptedAsInSource: readonly string[];
  readonly ok: boolean;
}

/**
 * Restores a local backup over the install database: checks the artifact
 * against its manifest, decrypts it, drops and recreates the database, runs
 * `pg_restore`, then runs `restore-verify` against the snapshot taken with the
 * backup. The decrypted dump is deleted afterwards. The caller stops the app
 * first.
 */
export async function restoreBackup(deps: JobDependencies, id: string): Promise<RestoreResult> {
  if (!isBackupId(id)) throw new RestoreError('BACKUP_ID_INVALID', 'The backup id is not valid.');
  const dir = join(backupsDir(deps.env), id);
  const record = await readRecord(deps.fs, join(dir, 'record.json'));
  if (
    record?.status !== 'succeeded' ||
    record.manifest === null ||
    record.files.artifact === null
  ) {
    throw new RestoreError('BACKUP_NOT_FOUND', `No successful backup ${id} is on this server.`);
  }
  const artifact = await deps.fs.readFile(join(dir, record.files.artifact));
  const integrity = evaluateBackupManifest(record.manifest, {
    now: deps.now(),
    maxAgeHours: 24 * 3650,
    minRetentionDays: 1,
    artifact,
  });
  if (integrity.failed.includes('ARTIFACT_DIGEST')) {
    throw new RestoreError('ARTIFACT_DIGEST', 'The backup file does not match its manifest.');
  }
  const url = deps.env['DATABASE_URL'] ?? '';
  if (url === '') throw new RestoreError('DATABASE_URL_MISSING', 'DATABASE_URL is required.');
  const name = databaseName(url);
  const dumpPath = join(dir, 'restore.dump');
  const key = parseBackupKey(deps.env['BACKUP_ENCRYPTION_KEY']);
  await deps.fs.writeFile(dumpPath, decryptBackup(artifact, key));
  try {
    const maintenance = new URL(url);
    maintenance.pathname = '/postgres';
    await deps.ops.withDatabase(maintenance.toString(), async (query) => {
      await query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await query(`CREATE DATABASE "${name}"`);
    });
    await deps.pgRestore(libpqEnvironment(url), name, dumpPath);
  } finally {
    await deps.fs.rm(dumpPath);
  }
  let verify: Record<string, unknown> | null = null;
  let ok = true;
  let acceptedAsInSource: string[] = [];
  if (record.files.snapshot !== null) {
    const snapshotPath = join(dir, record.files.snapshot);
    const result = await runOps(deps, [
      'restore-verify',
      '--expected',
      snapshotPath,
      '--out',
      join(dir, `restore-verify-${backupStamp(deps.now())}.json`),
    ]);
    verify = result.report;
    ok = result.code === 0;
    if (!ok && verify !== null && Array.isArray(verify['failed'])) {
      const source = RecoverySnapshotSchema.parse(
        JSON.parse((await deps.fs.readFile(snapshotPath)).toString('utf8')),
      );
      const failed = verify['failed'] as string[];
      acceptedAsInSource = failed.filter((check) => sourceAlreadyFailed(check, source));
      ok = failed.length > 0 && acceptedAsInSource.length === failed.length;
    }
  }
  return { id, restoredAt: deps.now().toISOString(), verify, acceptedAsInSource, ok };
}

/**
 * A restore reproduces the source. On a new install the source itself may not
 * have met a sign-in check yet (no administrator has set up MFA), and the
 * restored copy then fails it too. Those checks are accepted only when the
 * snapshot taken with the backup shows the same condition; counts, totals,
 * schema and integrity checks are never accepted.
 */
export function sourceAlreadyFailed(check: string, source: RecoverySnapshot): boolean {
  if (check === 'ADMINISTRATOR_SIGN_IN_POSSIBLE') {
    return source.integrity.activeAdministratorsWithMfa === 0;
  }
  if (check === 'FIRM_BOOTSTRAPPED') return !source.integrity.firmBootstrapped;
  return false;
}

/** Lists complete backups (manifests) on the target. Needs a list credential. */
export async function listTargetBackups(
  deps: JobDependencies,
  credentials?: { accessKeyId: string; secretAccessKey: string },
): Promise<{ key: string; size: number; lastModified: string }[]> {
  const environment = settingValue(deps.env, 'ENVIRONMENT') || 'production';
  const client = s3ClientFromEnv(deps.env, deps, credentials);
  const objects = await client.list(
    `${settingValue(deps.env, 'BACKUP_S3_PREFIX')}/${environment}/`,
  );
  return objects.filter((object) => object.key.endsWith('.manifest.json'));
}

/**
 * Proves the install credential cannot destroy a backup: uploads a probe
 * object under a unique key, then tries to delete it. The delete must be
 * refused. (Overwrites are refused by the bucket's object lock or versioning;
 * see the onboarding runbook.)
 */
export async function checkTargetIsAppendOnly(
  deps: JobDependencies,
): Promise<{ uploaded: boolean; deleteRefused: boolean; detail: string }> {
  const client = s3ClientFromEnv(deps.env, deps);
  const key = `${settingValue(deps.env, 'BACKUP_S3_PREFIX')}/probes/${newBackupId(deps.now(), deps.random)}.txt`;
  try {
    await client.put(key, Buffer.from('TaxDesk backup target probe. Safe to expire.\n'), {
      contentType: 'text/plain',
      ifNoneMatch: true,
    });
  } catch (error) {
    return {
      uploaded: false,
      deleteRefused: false,
      detail: redact(
        `Upload failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        deps.env,
      ),
    };
  }
  try {
    await client.delete(key);
    return {
      uploaded: true,
      deleteRefused: false,
      detail:
        'The install credential was able to DELETE an object. Replace it with an upload-only credential.',
    };
  } catch (error) {
    const status = error instanceof S3Error ? error.status : 0;
    return {
      uploaded: true,
      deleteRefused: status === 403,
      detail:
        status === 403
          ? 'Upload succeeded; delete was refused (HTTP 403).'
          : `Upload succeeded; delete failed unexpectedly (HTTP ${String(status)}).`,
    };
  }
}
