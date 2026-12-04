import { z } from 'zod';

/**
 * Monthly tax periods (Epic 10, ADR 0016). A monthly service's case covers one
 * calendar month, written `YYYY-MM` on the wire and stored as the first day of
 * that month. Every case writer (manual opening, import, and the monthly job)
 * uses these helpers, so the period, the derived tax year, and the due date
 * follow one rule.
 */

export const FILING_FREQUENCIES = ['annual', 'monthly'] as const;
export const FilingFrequencySchema = z.enum(FILING_FREQUENCIES);
export type FilingFrequency = z.infer<typeof FilingFrequencySchema>;

export const MONTHLY_DUE_DAY_LIMITS = {
  min: 1,
  /** Every month has a 28th, so a due day never needs clamping. */
  max: 28,
  default: 18,
} as const;

export const MonthlyDueDaySchema = z
  .number()
  .int('Use a whole day of the month.')
  .min(MONTHLY_DUE_DAY_LIMITS.min, 'Use a day from 1.')
  .max(MONTHLY_DUE_DAY_LIMITS.max, 'Use a day up to 28, so it exists in every month.');

export const TAX_PERIOD_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/u;

/** Years a period may fall in; the tax year it maps to stays within 2000–2100. */
const PERIOD_YEAR_MIN = 2000;
const PERIOD_YEAR_MAX = 2099;

export const TaxPeriodSchema = z
  .string()
  .regex(TAX_PERIOD_PATTERN, 'Use a month in YYYY-MM form.')
  .refine(
    (value) => {
      const year = Number(value.slice(0, 4));
      return year >= PERIOD_YEAR_MIN && year <= PERIOD_YEAR_MAX;
    },
    `Use a month from ${String(PERIOD_YEAR_MIN)} to ${String(PERIOD_YEAR_MAX)}.`,
  );

export type TaxPeriod = z.infer<typeof TaxPeriodSchema>;

function parts(period: string): { year: number; month: number } {
  const match = TAX_PERIOD_PATTERN.exec(period);
  if (match === null) {
    throw new Error(`Not a tax period: ${period}`);
  }
  return { year: Number(match[1]), month: Number(match[2]) };
}

function format(year: number, month: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
}

/** The month after `period`. */
export function nextTaxPeriod(period: string): string {
  const { year, month } = parts(period);
  return month === 12 ? format(year + 1, 1) : format(year, month + 1);
}

/** The month before `period`. */
export function previousTaxPeriod(period: string): string {
  const { year, month } = parts(period);
  return month === 1 ? format(year - 1, 12) : format(year, month - 1);
}

/**
 * Pakistan's tax year runs July to June and is named after the year it ends
 * in: July 2026 to June 2027 is tax year 2027, so November 2026 → 2027.
 */
export function taxYearForPeriod(period: string): number {
  const { year, month } = parts(period);
  return month >= 7 ? year + 1 : year;
}

/** The month a calendar date (`YYYY-MM-DD`) falls in. */
export function periodOfDate(date: string): string {
  return date.slice(0, 7);
}

/**
 * The period a monthly return case opened on `date` covers: the previous
 * month. A case opened on 1 December 2026 is for the November 2026 return.
 */
export function periodCoveredOn(date: string): string {
  return previousTaxPeriod(periodOfDate(date));
}

/** The date (`YYYY-MM-DD`) the case for `period` is opened: the 1st of the next month. */
export function periodOpeningDate(period: string): string {
  return `${nextTaxPeriod(period)}-01`;
}

/** The return for `period` is due on `dueDay` of the following month. */
export function periodDueDate(period: string, dueDay: number): string {
  if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > MONTHLY_DUE_DAY_LIMITS.max) {
    throw new Error('A monthly due day must be a whole number from 1 to 28.');
  }
  return `${nextTaxPeriod(period)}-${String(dueDay).padStart(2, '0')}`;
}

/** `YYYY-MM` → the stored first-of-month date `YYYY-MM-01`. */
export function periodToDate(period: string): string {
  parts(period);
  return `${period}-01`;
}

/** The stored first-of-month date → `YYYY-MM`. */
export function periodFromDate(date: string): string {
  const period = date.slice(0, 7);
  parts(period);
  return period;
}

const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

/** `2026-11` → `Nov 2026`. Display only. */
export function formatTaxPeriod(period: string): string {
  const { year, month } = parts(period);
  return `${MONTH_NAMES[month - 1] ?? ''} ${String(year)}`;
}
