import { describe, expect, it, vi } from 'vitest';
import { nextRunAfter, startSalesTaxScheduler } from './scheduler.js';

describe('nextRunAfter', () => {
  it('runs at 00:05 Asia/Karachi, which is 19:05 UTC the day before', () => {
    expect(nextRunAfter(new Date('2026-12-05T10:00:00Z')).toISOString()).toBe(
      '2026-12-05T19:05:00.000Z',
    );
  });

  it('rolls to the next day once today’s run has passed', () => {
    expect(nextRunAfter(new Date('2026-12-05T19:05:00Z')).toISOString()).toBe(
      '2026-12-06T19:05:00.000Z',
    );
    expect(nextRunAfter(new Date('2026-12-05T23:59:00Z')).toISOString()).toBe(
      '2026-12-06T19:05:00.000Z',
    );
  });

  it('is strictly after the given instant', () => {
    const at = new Date('2026-12-05T19:04:59.999Z');
    expect(nextRunAfter(at).toISOString()).toBe('2026-12-05T19:05:00.000Z');
  });

  it('crosses month and year ends', () => {
    expect(nextRunAfter(new Date('2026-12-31T20:00:00Z')).toISOString()).toBe(
      '2027-01-01T19:05:00.000Z',
    );
  });

  it('honors another timezone for the same local time', () => {
    expect(nextRunAfter(new Date('2026-12-05T00:00:00Z'), 'UTC').toISOString()).toBe(
      '2026-12-05T00:05:00.000Z',
    );
  });
});

describe('startSalesTaxScheduler', () => {
  function harness(start: string) {
    let current = new Date(start);
    const timers: { callback: () => void; delay: number; cleared: boolean }[] = [];
    const runJob = vi.fn().mockResolvedValue(undefined);
    const scheduler = startSalesTaxScheduler({
      env: { ENVIRONMENT: 'development', RELEASE_VERSION: 't' },
      dependencyFactory: () => Promise.reject(new Error('unused')),
      now: () => current,
      setTimer: (callback, delay) => {
        const timer = { callback, delay, cleared: false };
        timers.push(timer);
        return timer;
      },
      clearTimer: (handle) => {
        (handle as { cleared: boolean }).cleared = true;
      },
      runJob,
    });
    return {
      scheduler,
      runJob,
      timers,
      setNow: (value: string) => {
        current = new Date(value);
      },
    };
  }

  it('arms a timer for the next 00:05 Karachi and runs the job with that scheduled time', async () => {
    const h = harness('2026-12-05T10:00:00Z');
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]?.delay).toBe(9 * 3_600_000 + 5 * 60_000);

    h.setNow('2026-12-05T19:05:00Z');
    h.timers[0]?.callback();
    await h.scheduler.stop();

    expect(h.runJob).toHaveBeenCalledOnce();
    expect(h.runJob.mock.calls[0]?.[1]).toBe(Date.parse('2026-12-05T19:05:00Z'));
    expect(h.timers).toHaveLength(2);
    expect(h.scheduler.nextRunAt().toISOString()).toBe('2026-12-06T19:05:00.000Z');
  });

  it('does not run the same day twice when the timer fires a little early', async () => {
    const h = harness('2026-12-05T10:00:00Z');
    h.setNow('2026-12-05T19:04:59.900Z');
    h.timers[0]?.callback();
    await h.scheduler.stop();
    expect(h.scheduler.nextRunAt().toISOString()).toBe('2026-12-06T19:05:00.000Z');
  });

  it('repairs a missed day by running on the next scheduled time without catching up', async () => {
    const h = harness('2026-12-05T10:00:00Z');
    // The process was suspended past two scheduled times.
    h.setNow('2026-12-07T05:00:00Z');
    h.timers[0]?.callback();
    await h.scheduler.stop();
    expect(h.runJob).toHaveBeenCalledOnce();
    expect(h.scheduler.nextRunAt().toISOString()).toBe('2026-12-07T19:05:00.000Z');
  });

  it('keeps scheduling after a failed run and logs without the error message', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = harness('2026-12-05T10:00:00Z');
    h.runJob.mockRejectedValueOnce(new Error('postgres://user:secret@host/db refused'));
    h.setNow('2026-12-05T19:05:00Z');
    h.timers[0]?.callback();
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalled();
    });
    expect(h.timers).toHaveLength(2);
    const logged = String(log.mock.calls[0]?.[0]);
    expect(logged).toContain('sales_tax_job.failed');
    expect(logged).not.toContain('secret');
    log.mockRestore();
    await h.scheduler.stop();
  });

  it('skips a run while the previous one is still in progress', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = harness('2026-12-05T10:00:00Z');
    let finish: () => void = () => undefined;
    h.runJob.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    h.setNow('2026-12-05T19:05:00Z');
    h.timers[0]?.callback();
    h.setNow('2026-12-06T19:05:00Z');
    h.timers[1]?.callback();
    expect(h.runJob).toHaveBeenCalledOnce();
    finish();
    await h.scheduler.stop();
    log.mockRestore();
  });

  it('stop() clears the timer and waits for a run in progress', async () => {
    const h = harness('2026-12-05T10:00:00Z');
    let finished = false;
    h.runJob.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        setTimeout(() => {
          finished = true;
          resolve();
        }, 10);
      }),
    );
    h.timers[0]?.callback();
    await h.scheduler.stop();
    expect(finished).toBe(true);
    expect(h.timers.at(-1)?.cleared).toBe(true);
    h.timers.at(-1)?.callback();
    expect(h.runJob).toHaveBeenCalledOnce();
  });
});
