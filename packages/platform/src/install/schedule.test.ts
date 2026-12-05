import { describe, expect, it } from 'vitest';
import { isRunDue, nextRun, previousRun, timeZoneOffsetMinutes } from './schedule.js';

describe('backup schedule (Asia/Karachi)', () => {
  it('knows Karachi is UTC+5', () => {
    expect(timeZoneOffsetMinutes(new Date('2026-06-01T00:00:00Z'), 'Asia/Karachi')).toBe(300);
  });

  it('runs at 02:00 firm time, which is 21:00 UTC the day before', () => {
    expect(nextRun(new Date('2026-12-05T10:00:00Z'), '02:00').toISOString()).toBe(
      '2026-12-05T21:00:00.000Z',
    );
    expect(nextRun(new Date('2026-12-05T21:00:00Z'), '02:00').toISOString()).toBe(
      '2026-12-06T21:00:00.000Z',
    );
    expect(previousRun(new Date('2026-12-05T20:59:00Z'), '02:00').toISOString()).toBe(
      '2026-12-04T21:00:00.000Z',
    );
  });

  it('repairs a missed day: due when no success since the last scheduled time', () => {
    const now = new Date('2026-12-06T08:00:00Z'); // 13:00 Karachi
    expect(isRunDue(now, '02:00', null)).toBe(true);
    expect(isRunDue(now, '02:00', new Date('2026-12-05T21:00:30Z'))).toBe(false);
    // The server was down at 02:00 on the 6th (21:00 UTC on the 5th).
    expect(isRunDue(now, '02:00', new Date('2026-12-04T21:00:30Z'))).toBe(true);
  });

  it('does not run again the day an install made its first backup', () => {
    const installedAt = new Date('2026-12-05T10:00:00Z');
    expect(isRunDue(new Date('2026-12-05T11:00:00Z'), '02:00', installedAt)).toBe(false);
    expect(isRunDue(new Date('2026-12-05T21:00:01Z'), '02:00', installedAt)).toBe(true);
  });

  it('works for a timezone with daylight saving', () => {
    // 02:30 on the spring-forward day in New York does not exist; any valid instant is fine.
    expect(
      nextRun(new Date('2026-07-01T12:00:00Z'), '02:00', 'America/New_York').toISOString(),
    ).toBe('2026-07-02T06:00:00.000Z');
  });
});
