/**
 * Backup schedule (TD-012). The daily export runs at `BACKUP_TIME` in the
 * firm's timezone (Asia/Karachi). A day missed while the server or the
 * service was down is repaired as soon as the service starts.
 */

export const FIRM_TIME_ZONE = 'Asia/Karachi';

/** Offset of `timeZone` from UTC at `at`, in minutes (Asia/Karachi: +300). */
export function timeZoneOffsetMinutes(at: Date, timeZone: string): number {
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
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60_000);
}

function parseTime(time: string): { hour: number; minute: number } {
  const match = /^(\d{2}):(\d{2})$/u.exec(time);
  const hour = Number(match?.[1]);
  const minute = Number(match?.[2]);
  if (match === null || hour > 23 || minute > 59) {
    throw new Error('The backup time must be HH:MM.');
  }
  return { hour, minute };
}

/** The firm-local calendar date of `at` as UTC midnight of that date. */
function localDate(at: Date, timeZone: string): Date {
  const local = new Date(at.getTime() + timeZoneOffsetMinutes(at, timeZone) * 60_000);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()));
}

/** The UTC instant of `time` on the firm-local date `day` (UTC midnight). */
function instantOn(day: Date, time: string, timeZone: string): Date {
  const { hour, minute } = parseTime(time);
  const guess = new Date(day.getTime() + (hour * 60 + minute) * 60_000);
  const offset = timeZoneOffsetMinutes(guess, timeZone);
  return new Date(guess.getTime() - offset * 60_000);
}

/** The most recent scheduled run at or before `now`. */
export function previousRun(now: Date, time: string, timeZone = FIRM_TIME_ZONE): Date {
  const today = localDate(now, timeZone);
  const candidate = instantOn(today, time, timeZone);
  return candidate.getTime() <= now.getTime()
    ? candidate
    : instantOn(new Date(today.getTime() - 86_400_000), time, timeZone);
}

/** The next scheduled run strictly after `now`. */
export function nextRun(now: Date, time: string, timeZone = FIRM_TIME_ZONE): Date {
  const today = localDate(now, timeZone);
  const candidate = instantOn(today, time, timeZone);
  return candidate.getTime() > now.getTime()
    ? candidate
    : instantOn(new Date(today.getTime() + 86_400_000), time, timeZone);
}

/**
 * True when the most recent scheduled run has no successful export at or
 * after it: the service was down at the scheduled time, or that run failed.
 */
export function isRunDue(
  now: Date,
  time: string,
  lastSuccessAt: Date | null,
  timeZone = FIRM_TIME_ZONE,
): boolean {
  const due = previousRun(now, time, timeZone);
  return lastSuccessAt === null || lastSuccessAt.getTime() < due.getTime();
}
