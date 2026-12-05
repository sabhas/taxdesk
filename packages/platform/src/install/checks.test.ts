import { describe, expect, it } from 'vitest';
import { runBackupJob } from './backup-job.js';
import {
  configurationCheck,
  evaluateCertificate,
  evaluateDisk,
  evaluateMigrations,
  formatChecks,
  lastBackupCheck,
  runChecks,
  tlsCheckAddress,
  type CheckDependencies,
} from './checks.js';
import {
  COMMITTED_MANIFEST,
  INSTALL_ENV,
  fakeOps,
  fakeQuery,
  jobDeps,
  memoryFs,
} from './test-support.js';

const GIB = 1024 ** 3;
const NOW = new Date('2026-12-05T21:00:00Z');

function checkDeps(overrides: Partial<CheckDependencies> = {}): CheckDependencies {
  const fs = memoryFs({ '/app/database/migrations/manifest.json': COMMITTED_MANIFEST });
  return {
    env: INSTALL_ENV,
    now: () => NOW,
    fs,
    ops: fakeOps(fakeQuery(), fs),
    diskUsage: () => Promise.resolve({ totalBytes: 100 * GIB, freeBytes: 60 * GIB }),
    certificateExpiry: () => Promise.resolve(new Date('2027-02-01T00:00:00Z')),
    ...overrides,
  };
}

describe('doctor checks', () => {
  const a = { name: '0001_a.sql', checksum: 'a'.repeat(64) };
  const b = { name: '0002_b.sql', checksum: 'b'.repeat(64) };

  it('evaluates migration status', () => {
    expect(evaluateMigrations([a, b], [a, b])).toMatchObject({
      status: 'ok',
      detail: '2 applied, 0 pending; head 0002_b.sql.',
    });
    expect(evaluateMigrations([a, b], [a])).toMatchObject({
      status: 'fail',
      detail: '1 applied, 1 pending (first 0002_b.sql).',
    });
    expect(evaluateMigrations([a], [a, b]).detail).toMatch(/newer release/u);
    expect(evaluateMigrations([a], [{ ...a, checksum: 'c'.repeat(64) }]).detail).toMatch(/differ/u);
  });

  it('fails on low disk space by percentage or absolute size', () => {
    expect(evaluateDisk({ totalBytes: 100 * GIB, freeBytes: 50 * GIB }, 15).status).toBe('ok');
    expect(evaluateDisk({ totalBytes: 100 * GIB, freeBytes: 20 * GIB }, 15).status).toBe('warn');
    expect(evaluateDisk({ totalBytes: 100 * GIB, freeBytes: 10 * GIB }, 15).status).toBe('fail');
    expect(evaluateDisk({ totalBytes: 10 * GIB, freeBytes: 1.5 * GIB }, 10).status).toBe('fail');
  });

  it('fails when the certificate is close to expiry', () => {
    expect(evaluateCertificate(new Date('2027-01-30T00:00:00Z'), NOW, 14).status).toBe('ok');
    expect(evaluateCertificate(new Date('2026-12-23T00:00:00Z'), NOW, 14).status).toBe('warn');
    expect(evaluateCertificate(new Date('2026-12-15T00:00:00Z'), NOW, 14).status).toBe('fail');
  });

  it('checks the edge address on the Compose network by default', () => {
    expect(tlsCheckAddress({})).toEqual({ host: 'caddy', port: 443 });
    expect(tlsCheckAddress({ TAXDESK_TLS_CHECK_ADDRESS: 'localhost:8443' })).toEqual({
      host: 'localhost',
      port: 8443,
    });
  });

  it('reports configuration problems by name only', () => {
    const check = configurationCheck({ ...INSTALL_ENV, EDGE_MODE: 'weird-value' });
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('EDGE_MODE must be one of direct, cloudflare');
    expect(check.detail).not.toContain('weird-value');
  });

  it('fails when no backup ran, passes after one, and fails when it goes stale', async () => {
    const job = jobDeps({ now: () => NOW });
    const deps = checkDeps({ fs: job.fs });
    expect((await lastBackupCheck(deps)).detail).toBe('No backup has run on this install.');
    await runBackupJob(job, 'install');
    expect((await lastBackupCheck(deps)).status).toBe('ok');
    const later = await lastBackupCheck({
      ...deps,
      now: () => new Date(NOW.getTime() + 31 * 3_600_000),
    });
    expect(later.status).toBe('fail');
    expect(later.detail).toContain('EXPORT_FRESH');
  });

  it('fails when the latest attempt failed after an older success', async () => {
    const job = jobDeps({ now: () => NOW });
    await runBackupJob(job, 'install');
    const failing = jobDeps({
      fs: job.fs,
      now: () => new Date(NOW.getTime() + 60_000),
      dump: () => Promise.reject(new Error('boom')),
    });
    await runBackupJob(failing, 'scheduled');
    const check = await lastBackupCheck(checkDeps({ fs: job.fs }));
    expect(check.status).toBe('fail');
    expect(check.detail).toMatch(/failed at export \(DUMP_FAILED\)/u);
  });

  it('runs every check without printing a secret', async () => {
    const job = jobDeps({ now: () => NOW });
    job.fs.files.set('/app/database/migrations/manifest.json', Buffer.from(COMMITTED_MANIFEST));
    await runBackupJob(job, 'install');
    const checks = await runChecks(checkDeps({ fs: job.fs, env: INSTALL_ENV }));
    expect(checks.map((check) => check.id)).toEqual([
      'VERSION',
      'CONFIGURATION',
      'MIGRATIONS',
      'DISK_SPACE',
      'CERTIFICATE',
      'LAST_BACKUP',
    ]);
    expect(checks.filter((check) => check.status === 'fail')).toEqual([]);
    const text = formatChecks(checks).join('\n');
    for (const secret of [
      'db-password-value',
      'uploader-secret-value',
      INSTALL_ENV['BACKUP_ENCRYPTION_KEY'] ?? '',
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it('fails the certificate check when the edge does not answer', async () => {
    const checks = await runChecks(
      checkDeps({ certificateExpiry: () => Promise.reject(new Error('ECONNREFUSED')) }),
    );
    expect(checks.find((check) => check.id === 'CERTIFICATE')).toMatchObject({ status: 'fail' });
  });
});
