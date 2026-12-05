import type { ApiBindings } from '../config.js';
import type { DependencyFactory } from '../dependencies.js';
import { runScheduledSalesTaxJob } from '../scheduled.js';

/** The firm's timezone, and the local time the daily job runs (Epic 10, ADR 0016). */
export const SALES_TAX_JOB_TIME_ZONE = 'Asia/Karachi';
export const SALES_TAX_JOB_LOCAL_HOUR = 0;
export const SALES_TAX_JOB_LOCAL_MINUTE = 5;

function offsetMinutes(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const get = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
  const localAsUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return Math.round((localAsUtc - Math.floor(at.getTime() / 1000) * 1000) / 60_000);
}

/**
 * The next instant strictly after `after` at which the wall clock in `timeZone`
 * reads `hour:minute`.
 */
export function nextRunAfter(
  after: Date,
  timeZone: string = SALES_TAX_JOB_TIME_ZONE,
  hour: number = SALES_TAX_JOB_LOCAL_HOUR,
  minute: number = SALES_TAX_JOB_LOCAL_MINUTE,
): Date {
  const offset = offsetMinutes(after, timeZone);
  const local = new Date(after.getTime() + offset * 60_000);
  for (let dayOffset = 0; dayOffset <= 2; dayOffset += 1) {
    const candidateLocal = Date.UTC(
      local.getUTCFullYear(),
      local.getUTCMonth(),
      local.getUTCDate() + dayOffset,
      hour,
      minute,
    );
    const candidate = new Date(
      candidateLocal - offsetMinutes(new Date(candidateLocal - offset * 60_000), timeZone) * 60_000,
    );
    if (candidate.getTime() > after.getTime()) {
      return candidate;
    }
  }
  throw new Error('Could not compute the next scheduled run.');
}

export interface SalesTaxSchedulerOptions {
  readonly env: ApiBindings;
  readonly dependencyFactory: DependencyFactory;
  readonly now?: () => Date;
  /** Injected by tests; defaults to the global timers. */
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly runJob?: typeof runScheduledSalesTaxJob;
}

export interface SalesTaxScheduler {
  /** The instant the next run is due. */
  nextRunAt(): Date;
  /** Stops the timer and waits for a run in progress. */
  stop(): Promise<void>;
}

/**
 * Runs the monthly sales tax job every day at 00:05 `Asia/Karachi` from an
 * in-process timer, replacing the Workers cron trigger. The job is
 * idempotent and opens any missing return case for the current period, so a
 * day missed while the process was down is repaired by the next run. An install
 * runs one app container, so no cross-process lock is needed; a run is never
 * started while the previous one is still in progress.
 */
export function startSalesTaxScheduler(options: SalesTaxSchedulerOptions): SalesTaxScheduler {
  const now = options.now ?? (() => new Date());
  const setTimer = options.setTimer ?? ((callback, delay) => setTimeout(callback, delay));
  const clearTimer =
    options.clearTimer ??
    ((handle) => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    });
  const runJob = options.runJob ?? runScheduledSalesTaxJob;

  let stopped = false;
  let timer: unknown;
  let due = nextRunAfter(now());
  let running: Promise<void> | undefined;

  const arm = (): void => {
    timer = setTimer(fire, Math.max(0, due.getTime() - now().getTime()));
  };

  const fire = (): void => {
    if (stopped) {
      return;
    }
    const scheduledTime = due.getTime();
    // Next run is strictly after both this one and the present, so a timer that
    // fires a little early cannot run the same day twice.
    due = nextRunAfter(new Date(Math.max(scheduledTime, now().getTime())));
    if (running === undefined) {
      running = runJob(options.env, scheduledTime, options.dependencyFactory)
        .catch((error: unknown) => {
          console.error(
            JSON.stringify({
              level: 'error',
              event: 'sales_tax_job.failed',
              errorName: error instanceof Error ? error.name : 'UnknownError',
            }),
          );
        })
        .finally(() => {
          running = undefined;
        });
    } else {
      console.error(
        JSON.stringify({ level: 'warn', event: 'sales_tax_job.skipped_still_running' }),
      );
    }
    arm();
  };

  arm();

  return {
    nextRunAt: () => due,
    async stop() {
      stopped = true;
      clearTimer(timer);
      await running;
    },
  };
}
