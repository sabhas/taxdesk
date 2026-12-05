import { describe, expect, it } from 'vitest';
import { decryptBackup, parseBackupKey } from '../backup.js';
import { RecoverySnapshotSchema } from '../recovery.js';
import {
  checkTargetIsAppendOnly,
  databaseName,
  downloadBackup,
  pruneLocalBackups,
  readRecord,
  restoreBackup,
  runBackupJob,
  sourceAlreadyFailed,
} from './backup-job.js';
import {
  COMMITTED_MANIFEST,
  INSTALL_ENV,
  fakeQuery,
  fakeTarget,
  jobDeps,
  memoryFs,
} from './test-support.js';

describe('backup job', () => {
  it('snapshots, exports, encrypts and uploads under a fresh folder', async () => {
    const target = fakeTarget();
    const deps = jobDeps({ target });
    const record = await runBackupJob(deps, 'scheduled');
    expect(record.status).toBe('succeeded');
    expect(record.id).toBe('20261205T210000Z-000001');
    const folder = 'taxdesk/production/20261205T210000Z-000001/';
    expect(record.target).toEqual({
      bucket: 'firm-backups',
      prefix: folder,
      artifactKey: `${folder}taxdesk-production-20261205T210000Z.dump.enc`,
      manifestKey: `${folder}taxdesk-production-20261205T210000Z.manifest.json`,
      snapshotKey: `${folder}recovery-snapshot.json`,
    });
    // The manifest is uploaded last, and nothing is ever written to a shared key.
    expect(target.requests.map((request) => request.key)).toEqual([
      record.target?.artifactKey,
      record.target?.snapshotKey,
      record.target?.manifestKey,
    ]);
    const artifact = target.objects.get(record.target?.artifactKey ?? '') ?? Buffer.alloc(0);
    const plain = decryptBackup(artifact, parseBackupKey(INSTALL_ENV['BACKUP_ENCRYPTION_KEY']));
    expect(plain.toString()).toBe('PGDMP fake custom archive');
    expect(record.manifest?.source.migrationHead).toBe('0002_second.sql');
    expect(record.manifest?.retention.days).toBe(35);
    expect((await readRecord(deps.fs, '/state/backups/last-success.json'))?.id).toBe(record.id);
  });

  it('never reuses a key: two backups in the same second get different folders', async () => {
    const target = fakeTarget();
    const deps = jobDeps({ target });
    const first = await runBackupJob(deps, 'manual');
    const second = await runBackupJob(deps, 'manual');
    expect(first.target?.prefix).not.toBe(second.target?.prefix);
    expect(second.status).toBe('succeeded');
  });

  it('records a failed export and uploads its manifest so the target shows it', async () => {
    const target = fakeTarget();
    const deps = jobDeps({
      target,
      dump: () => Promise.reject(new Error('pg_dump: password authentication failed')),
    });
    const record = await runBackupJob(deps, 'scheduled');
    expect(record).toMatchObject({
      status: 'failed',
      failedStage: 'export',
      failureCode: 'DUMP_FAILED',
    });
    expect([...target.objects.keys()]).toEqual([
      'taxdesk/production/20261205T210000Z-000001/taxdesk-production-20261205T210000Z.manifest.json',
    ]);
    expect(await readRecord(deps.fs, '/state/backups/last-success.json')).toBeNull();
    expect((await readRecord(deps.fs, '/state/backups/latest.json'))?.status).toBe('failed');
  });

  it('records an upload failure with the S3 status, not the response', async () => {
    const target = fakeTarget();
    target.failPuts = true;
    const record = await runBackupJob(jobDeps({ target }), 'pre-upgrade');
    expect(record).toMatchObject({
      status: 'failed',
      failedStage: 'upload',
      failureCode: 'S3_500_InternalError',
    });
  });

  it('fails at the snapshot stage when the database does not answer', async () => {
    const record = await runBackupJob(
      jobDeps({
        query: fakeQuery({ failVersion: false }),
        env: { ...INSTALL_ENV, DATABASE_URL: '' },
      }),
      'manual',
    );
    expect(record).toMatchObject({ status: 'failed', failedStage: 'snapshot' });
  });

  it('keeps the newest local copies and the newest pre-upgrade backups', async () => {
    const deps = jobDeps({});
    const ids: string[] = [];
    for (const reason of [
      'pre-upgrade',
      'scheduled',
      'scheduled',
      'pre-upgrade',
      'scheduled',
      'scheduled',
      'pre-upgrade',
    ] as const) {
      ids.push((await runBackupJob(deps, reason)).id);
    }
    const removed = await pruneLocalBackups(deps);
    // Oldest scheduled and oldest pre-upgrade go.
    expect(removed.sort()).toEqual([ids[0], ids[1]].sort());
  });

  it('proves the credential cannot delete', async () => {
    const result = await checkTargetIsAppendOnly(jobDeps({}));
    expect(result).toEqual({
      uploaded: true,
      deleteRefused: true,
      detail: 'Upload succeeded; delete was refused (HTTP 403).',
    });
  });
});

describe('restore', () => {
  it('decrypts, recreates the database, restores and verifies against the snapshot', async () => {
    const fs = memoryFs({ '/app/database/migrations/manifest.json': COMMITTED_MANIFEST });
    const query = fakeQuery();
    const restored: string[] = [];
    const deps = jobDeps({ fs, query, restored });
    const record = await runBackupJob(deps, 'pre-upgrade');
    const result = await restoreBackup(deps, record.id);
    expect(result.ok).toBe(true);
    expect(result.verify?.['check']).toBe('restore-verify');
    expect(query.statements).toContain('DROP DATABASE IF EXISTS "taxdesk" WITH (FORCE)');
    expect(query.statements).toContain('CREATE DATABASE "taxdesk"');
    expect(restored).toEqual([`taxdesk:/state/backups/${record.id}/restore.dump`]);
    expect(fs.files.has(`/state/backups/${record.id}/restore.dump`)).toBe(false);
  });

  it('accepts a sign-in check only when the source failed it too', async () => {
    const noMfa = (sql: string) => {
      if (sql.includes('AS firm')) {
        return Promise.resolve([
          { firm: true, admins: 0, orphans: 0, case_mismatches: 0, balance_mismatches: 0 },
        ]);
      }
      return fakeQuery()(sql);
    };
    const fs = memoryFs({ '/app/database/migrations/manifest.json': COMMITTED_MANIFEST });
    const deps = jobDeps({ fs, query: noMfa });
    const record = await runBackupJob(deps, 'pre-upgrade');
    const result = await restoreBackup(deps, record.id);
    expect(result).toMatchObject({
      ok: true,
      acceptedAsInSource: ['ADMINISTRATOR_SIGN_IN_POSSIBLE'],
    });
    expect(
      sourceAlreadyFailed(
        'RECORD_COUNTS_MATCH',
        RecoverySnapshotSchema.parse(
          JSON.parse(String(fs.files.get(`/state/backups/${record.id}/recovery-snapshot.json`))),
        ),
      ),
    ).toBe(false);
  });

  it('refuses an artifact that does not match its manifest', async () => {
    const deps = jobDeps({});
    const record = await runBackupJob(deps, 'manual');
    const path = `/state/backups/${record.id}/${record.files.artifact ?? ''}`;
    const data = Buffer.from(deps.fs.files.get(path) ?? Buffer.alloc(0));
    data[data.length - 1] = (data[data.length - 1] ?? 0) ^ 1;
    deps.fs.files.set(path, data);
    await expect(restoreBackup(deps, record.id)).rejects.toThrow(/does not match/u);
  });

  it('downloads a backup from the target into a fresh install and restores it', async () => {
    const target = fakeTarget();
    const source = await runBackupJob(jobDeps({ target }), 'scheduled');
    const fresh = jobDeps({
      target,
      fs: memoryFs({ '/app/database/migrations/manifest.json': COMMITTED_MANIFEST }),
    });
    const id = await downloadBackup(fresh, source.target?.manifestKey ?? '');
    expect(id).toBe(source.id);
    const result = await restoreBackup(fresh, id);
    expect(result.ok).toBe(true);
  });

  it('accepts only simple database names', () => {
    expect(databaseName('postgres://u:p@h/taxdesk')).toBe('taxdesk');
    expect(() => databaseName('postgres://u:p@h/tax%22desk')).toThrow();
  });
});
