import { describe, expect, it } from 'vitest';
import type { AlertMessage, AlertSender } from './alerts.js';
import { readRecord } from './backup-job.js';
import type { CheckDependencies } from './checks.js';
import { runService, serviceTick, shouldRunBackup, type ServiceDependencies } from './service.js';
import { COMMITTED_MANIFEST, INSTALL_ENV, fakeOps, fakeQuery, jobDeps } from './test-support.js';

const GIB = 1024 ** 3;

function serviceDeps(
  clock: { now: Date },
  options: { freeGib?: number; failAlerts?: boolean } = {},
) {
  const sent: AlertMessage[][] = [];
  const logs: Record<string, unknown>[] = [];
  const env = { ...INSTALL_ENV, BACKUP_TIME: '02:00' };
  const job = jobDeps({ now: () => clock.now, env });
  job.fs.files.set('/app/database/migrations/manifest.json', Buffer.from(COMMITTED_MANIFEST));
  const checks: CheckDependencies = {
    env,
    now: () => clock.now,
    fs: job.fs,
    ops: fakeOps(fakeQuery(), job.fs),
    diskUsage: () =>
      Promise.resolve({ totalBytes: 100 * GIB, freeBytes: (options.freeGib ?? 60) * GIB }),
    certificateExpiry: () => Promise.resolve(new Date('2027-03-01T00:00:00Z')),
  };
  const alerts: AlertSender = {
    channel: 'webhook',
    send: (_subject, _text, messages) => {
      if (options.failAlerts === true) return Promise.reject(new Error('unreachable'));
      sent.push([...messages]);
      return Promise.resolve();
    },
  };
  const deps: ServiceDependencies = {
    job,
    checks,
    alerts,
    log: (event) => logs.push(event),
    sleep: () => Promise.resolve(),
    stopping: () => false,
  };
  return { deps, sent, logs, job };
}

describe('backup service', () => {
  it('repairs a missed day on start, then waits for the next scheduled time', async () => {
    const clock = { now: new Date('2026-12-05T10:00:00Z') };
    const { deps, job } = serviceDeps(clock);
    await serviceTick(deps);
    const first = await readRecord(job.fs, '/state/backups/last-success.json');
    expect(first?.reason).toBe('scheduled');
    clock.now = new Date('2026-12-05T11:00:00Z');
    await serviceTick(deps);
    expect((await readRecord(job.fs, '/state/backups/last-success.json'))?.id).toBe(first?.id);
    clock.now = new Date('2026-12-05T21:00:05Z');
    await serviceTick(deps);
    expect((await readRecord(job.fs, '/state/backups/last-success.json'))?.id).not.toBe(first?.id);
  });

  it('retries a failed scheduled export only after an hour', () => {
    const now = new Date('2026-12-05T22:00:00Z');
    const failed = {
      schemaVersion: 1 as const,
      id: '20261205T213000Z-000001',
      reason: 'scheduled' as const,
      startedAt: '2026-12-05T21:30:00.000Z',
      finishedAt: '2026-12-05T21:30:05.000Z',
      status: 'failed' as const,
      failedStage: 'upload' as const,
      failureCode: 'S3_500_InternalError',
      manifest: null,
      files: { artifact: null, manifest: null, snapshot: null },
      target: null,
    };
    expect(shouldRunBackup(now, '02:00', null, failed)).toBe(false);
    expect(shouldRunBackup(new Date('2026-12-05T22:30:00Z'), '02:00', null, failed)).toBe(true);
  });

  it('alerts once on low disk space and once when it recovers', async () => {
    const clock = { now: new Date('2026-12-05T10:00:00Z') };
    const low = serviceDeps(clock, { freeGib: 5 });
    await serviceTick(low.deps);
    clock.now = new Date('2026-12-05T11:00:00Z');
    await serviceTick(low.deps);
    expect(low.sent).toEqual([
      [expect.objectContaining({ kind: 'failing', checkId: 'DISK_SPACE' })],
    ]);
    const healthy = {
      ...low.deps,
      checks: {
        ...low.deps.checks,
        diskUsage: () => Promise.resolve({ totalBytes: 100 * GIB, freeBytes: 60 * GIB }),
      },
    };
    clock.now = new Date('2026-12-05T12:00:00Z');
    await serviceTick(healthy);
    expect(low.sent[1]).toEqual([
      expect.objectContaining({ kind: 'recovered', checkId: 'DISK_SPACE' }),
    ]);
  });

  it('alerts on a failed export and keeps retrying delivery until it succeeds', async () => {
    const clock = { now: new Date('2026-12-05T10:00:00Z') };
    const broken = serviceDeps(clock, { failAlerts: true });
    broken.job.fs.files.delete('/app/database/migrations/manifest.json');
    await serviceTick(broken.deps);
    expect(broken.logs.some((log) => log['event'] === 'alert.failed')).toBe(true);
    expect(broken.job.fs.files.has('/state/alerts.json')).toBe(false);
  });

  it('stops when asked', async () => {
    const clock = { now: new Date('2026-12-05T10:00:00Z') };
    const { deps, logs } = serviceDeps(clock);
    let ticks = 0;
    await runService({
      ...deps,
      sleep: () => {
        ticks += 1;
        return Promise.resolve();
      },
      stopping: () => ticks >= 2,
    });
    expect(logs.at(-1)).toEqual({ event: 'backup-service.stopped' });
    expect(logs.filter((log) => log['event'] === 'health.checked')).toHaveLength(2);
  });
});
