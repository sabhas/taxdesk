import { join } from 'node:path';
import {
  alertSubject,
  alertText,
  parseAlertState,
  planAlerts,
  type AlertSender,
} from './alerts.js';
import {
  backupsDir,
  pruneLocalBackups,
  readRecord,
  runBackupJob,
  stateDir,
  type BackupRecord,
  type JobDependencies,
} from './backup-job.js';
import { runChecks, type CheckDependencies, type DoctorCheck } from './checks.js';
import { isRunDue, nextRun } from './schedule.js';
import { redact, settingValue } from './settings.js';

/**
 * The `backup` Compose service (TD-012): a long-lived loop that runs the
 * daily export at `BACKUP_TIME` (firm time), repairs a missed day when it
 * starts, retries a failed export each hour, and every hour runs the doctor
 * checks and sends deduplicated alerts.
 */

export const MONITOR_INTERVAL_MS = 60 * 60 * 1000;
/** A failed scheduled export is retried no sooner than this. */
export const RETRY_AFTER_MS = 60 * 60 * 1000;

export interface ServiceDependencies {
  readonly job: JobDependencies;
  readonly checks: CheckDependencies;
  readonly alerts: AlertSender;
  readonly log: (event: Record<string, unknown>) => void;
  /** Resolves after `ms`, or early when the service is stopping. */
  readonly sleep: (ms: number) => Promise<void>;
  readonly stopping: () => boolean;
}

export function shouldRunBackup(
  now: Date,
  time: string,
  lastSuccess: BackupRecord | null,
  latest: BackupRecord | null,
): boolean {
  const lastSuccessAt = lastSuccess === null ? null : new Date(lastSuccess.startedAt);
  if (!isRunDue(now, time, lastSuccessAt)) return false;
  if (latest !== null && latest.status === 'failed') {
    return now.getTime() - new Date(latest.startedAt).getTime() >= RETRY_AFTER_MS;
  }
  return true;
}

/** One pass: maybe back up, then check and alert. Returns the checks. */
export async function serviceTick(deps: ServiceDependencies): Promise<DoctorCheck[]> {
  const { env, fs } = deps.job;
  const now = deps.job.now();
  const root = backupsDir(env);
  await fs.mkdir(root);
  const time = settingValue(env, 'BACKUP_TIME');
  const lastSuccess = await readRecord(fs, join(root, 'last-success.json'));
  const latest = await readRecord(fs, join(root, 'latest.json'));
  if (shouldRunBackup(now, time, lastSuccess, latest)) {
    deps.log({ event: 'backup.started', reason: 'scheduled' });
    try {
      const record = await runBackupJob(deps.job, 'scheduled');
      deps.log({
        event: record.status === 'succeeded' ? 'backup.succeeded' : 'backup.failed',
        id: record.id,
        failedStage: record.failedStage,
        failureCode: record.failureCode,
      });
      await pruneLocalBackups(deps.job);
    } catch (error) {
      deps.log({
        event: 'backup.failed',
        errorName: error instanceof Error ? error.name : 'Error',
      });
    }
  }

  const checks = await runChecks(deps.checks);
  const statePath = join(stateDir(env), 'alerts.json');
  const state = parseAlertState(
    (await fs.exists(statePath)) ? (await fs.readFile(statePath)).toString('utf8') : undefined,
  );
  const { messages, next } = planAlerts(
    checks.filter((check) => check.id !== 'VERSION'),
    state,
    deps.job.now(),
  );
  if (messages.length > 0) {
    const domain = settingValue(env, 'TAXDESK_DOMAIN');
    try {
      await deps.alerts.send(
        alertSubject(domain, messages),
        alertText(domain, messages, deps.job.now()),
        messages,
      );
      // Saved only once delivered, so an undelivered alert is retried next hour.
      await fs.writeFile(statePath, `${JSON.stringify(next, null, 2)}\n`);
      deps.log({
        event: 'alert.sent',
        channel: deps.alerts.channel,
        alerts: messages.map((m) => `${m.kind}:${m.checkId}`),
      });
    } catch (error) {
      deps.log({
        event: 'alert.failed',
        channel: deps.alerts.channel,
        detail: redact(error instanceof Error ? error.message : 'unknown error', env),
      });
    }
  } else {
    await fs.writeFile(statePath, `${JSON.stringify(next, null, 2)}\n`);
  }
  return checks;
}

export async function runService(deps: ServiceDependencies): Promise<void> {
  const time = settingValue(deps.job.env, 'BACKUP_TIME');
  deps.log({ event: 'backup-service.started', backupTime: time, timeZone: 'Asia/Karachi' });
  while (!deps.stopping()) {
    try {
      const checks = await serviceTick(deps);
      deps.log({
        event: 'health.checked',
        failing: checks.filter((check) => check.status === 'fail').map((check) => check.id),
      });
    } catch (error) {
      deps.log({
        event: 'backup-service.error',
        errorName: error instanceof Error ? error.name : 'Error',
      });
    }
    if (deps.stopping()) break;
    const now = deps.job.now();
    const untilBackup = nextRun(now, time).getTime() - now.getTime();
    await deps.sleep(Math.max(1000, Math.min(MONITOR_INTERVAL_MS, untilBackup + 1000)));
  }
  deps.log({ event: 'backup-service.stopped' });
}
