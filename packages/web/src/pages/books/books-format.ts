import {
  fiscalYearRangeOf,
  monthRangeOf,
  quarterRangeOf,
  type BookkeepingEntry,
  type EntryKind,
} from '@taxdesk/shared';

export { PAYMENT_METHOD_LABELS, formatDate, money } from '../billing/billing-format.js';

type BadgeVariant = 'default' | 'secondary' | 'success' | 'warning' | 'destructive' | 'outline';

export const KIND_LABELS: Readonly<
  Record<EntryKind, { one: string; many: string; party: string }>
> = {
  expense: { one: 'expense', many: 'Expenses', party: 'Vendor' },
  income: { one: 'other income', many: 'Other income', party: 'Source' },
};

/** What the status column says: draft, posted, reversed, or a reversal entry. */
export function entryState(entry: BookkeepingEntry): {
  readonly label: string;
  readonly variant: BadgeVariant;
} {
  if (entry.reversesEntryId !== null) return { label: 'Reversal', variant: 'secondary' };
  if (entry.status === 'draft') return { label: 'Draft', variant: 'outline' };
  if (entry.reversedByEntryId !== null) return { label: 'Reversed', variant: 'warning' };
  return { label: 'Posted', variant: 'success' };
}

export function localToday(): string {
  return new Intl.DateTimeFormat('en-CA').format(new Date());
}

export type RangeChoice = 'month' | 'quarter' | 'fiscal_year' | 'custom';

export function rangeFor(
  choice: Exclude<RangeChoice, 'custom'>,
  today: string,
  fiscalYearStartMonth: number,
): { from: string; to: string } {
  if (choice === 'month') return monthRangeOf(today);
  if (choice === 'quarter') return quarterRangeOf(today);
  return fiscalYearRangeOf(today, fiscalYearStartMonth);
}

export const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

/** `2026-05` → `May 2026`. */
export function monthLabel(month: string): string {
  const name = MONTH_NAMES[Number(month.slice(5, 7)) - 1] ?? month;
  return `${name} ${month.slice(0, 4)}`;
}
