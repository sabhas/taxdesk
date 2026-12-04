import { z } from 'zod';
import { PaymentMethodSchema } from './billing.js';
import { IsoDateSchema } from './case.js';
import { UuidV7Schema } from './id.js';
import { MinorAmountSchema } from './service-type.js';

/**
 * Basic bookkeeping contracts (Epic 9, ADR 0015). The firm's own books:
 * single-entry, cash basis, PKR. Entries are drafted, posted (immutable), and
 * corrected only by one linked reversal. Invoice income is never copied: reports
 * read it from payments and payment reversals.
 */

export const BOOKKEEPING_LIMITS = {
  categoryNameMax: 80,
  counterpartyMax: 160,
  descriptionMax: 500,
  reasonMax: 500,
  fileNameMax: 180,
  /** Receipts for one entry. */
  receiptsPerEntryMax: 10,
  /** Receipts are sent in one request, so the limit is the single-request size. */
  receiptMaxBytes: 4 * 1024 * 1024,
  receiptContentTypes: ['application/pdf', 'image/jpeg', 'image/png'],
  /** The longest range the monthly summary accepts, in months. */
  monthlySummaryMaxMonths: 24,
  defaultLimit: 25,
  maxLimit: 100,
} as const;

export const ENTRY_KINDS = ['expense', 'income'] as const;
export const EntryKindSchema = z.enum(ENTRY_KINDS);
export type EntryKind = z.infer<typeof EntryKindSchema>;

export const ENTRY_STATUSES = ['draft', 'posted'] as const;
export const EntryStatusSchema = z.enum(ENTRY_STATUSES);
export type EntryStatus = z.infer<typeof EntryStatusSchema>;

export const ReceiptContentTypeSchema = z.enum(BOOKKEEPING_LIMITS.receiptContentTypes);
export type ReceiptContentType = z.infer<typeof ReceiptContentTypeSchema>;

/** A booked amount is always greater than zero; direction comes from the kind and reversal. */
export const EntryAmountSchema = MinorAmountSchema.refine(
  (value) => value > 0,
  'Enter an amount greater than zero.',
);

// ---------------------------------------------------------------------------
// Categories (TD-902)
// ---------------------------------------------------------------------------

const CategoryNameSchema = z
  .string()
  .trim()
  .min(1, 'Enter a category name.')
  .max(BOOKKEEPING_LIMITS.categoryNameMax, 'Use a shorter name.');

export const BookkeepingCategoryCreateRequestSchema = z
  .object({ kind: EntryKindSchema, name: CategoryNameSchema })
  .strict();
export type BookkeepingCategoryCreateRequest = z.infer<
  typeof BookkeepingCategoryCreateRequestSchema
>;

export const BookkeepingCategoryUpdateRequestSchema = z
  .object({ name: CategoryNameSchema })
  .strict();
export type BookkeepingCategoryUpdateRequest = z.infer<
  typeof BookkeepingCategoryUpdateRequestSchema
>;

export const BookkeepingCategorySchema = z
  .object({
    id: UuidV7Schema,
    kind: EntryKindSchema,
    name: CategoryNameSchema,
    state: z.enum(['active', 'archived']),
    archivedAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    version: z.number().int().positive(),
  })
  .strict();
export type BookkeepingCategory = z.infer<typeof BookkeepingCategorySchema>;

export const BookkeepingCategoryListQuerySchema = z
  .object({
    kind: EntryKindSchema.optional(),
    state: z.enum(['active', 'archived', 'all']).default('active'),
  })
  .strict();
export type BookkeepingCategoryListQuery = z.infer<typeof BookkeepingCategoryListQuerySchema>;

export const BookkeepingCategoryListSchema = z
  .object({ categories: z.array(BookkeepingCategorySchema) })
  .strict();
export type BookkeepingCategoryList = z.infer<typeof BookkeepingCategoryListSchema>;

// ---------------------------------------------------------------------------
// Entries (TD-903, TD-905, TD-906)
// ---------------------------------------------------------------------------

const entryFields = {
  entryDate: IsoDateSchema,
  categoryId: UuidV7Schema,
  /** The vendor of an expense or the source of other income. */
  counterparty: z
    .string()
    .trim()
    .min(1, 'Enter who this is from or to.')
    .max(BOOKKEEPING_LIMITS.counterpartyMax, 'Use a shorter name.'),
  method: PaymentMethodSchema,
  amountMinor: EntryAmountSchema,
  description: z
    .string()
    .trim()
    .max(BOOKKEEPING_LIMITS.descriptionMax, 'Use a shorter description.')
    .default(''),
  clientId: UuidV7Schema.nullable().default(null),
  caseId: UuidV7Schema.nullable().default(null),
  /** Expenses only: a cost to pass on to the client later. */
  reimbursable: z.boolean().default(false),
};

export const EntryDraftRequestSchema = z.object(entryFields).strict();
export type EntryDraftRequest = z.infer<typeof EntryDraftRequestSchema>;
export type EntryDraftRequestInput = z.input<typeof EntryDraftRequestSchema>;

export const EntryCreateRequestSchema = z
  .object({ kind: EntryKindSchema, ...entryFields })
  .strict();
export type EntryCreateRequest = z.infer<typeof EntryCreateRequestSchema>;
export type EntryCreateRequestInput = z.input<typeof EntryCreateRequestSchema>;

export const EntryReverseRequestSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1, 'Enter a reason for the reversal.')
      .max(BOOKKEEPING_LIMITS.reasonMax, 'Use a shorter reason.'),
  })
  .strict();
export type EntryReverseRequest = z.infer<typeof EntryReverseRequestSchema>;

export const BookkeepingReceiptSchema = z
  .object({
    id: UuidV7Schema,
    entryId: UuidV7Schema,
    fileName: z.string().min(1).max(BOOKKEEPING_LIMITS.fileNameMax),
    contentType: ReceiptContentTypeSchema,
    sizeBytes: z.number().int().positive(),
    uploadedAt: z.iso.datetime(),
  })
  .strict();
export type BookkeepingReceipt = z.infer<typeof BookkeepingReceiptSchema>;

export const BookkeepingReceiptListSchema = z
  .object({ receipts: z.array(BookkeepingReceiptSchema) })
  .strict();
export type BookkeepingReceiptList = z.infer<typeof BookkeepingReceiptListSchema>;

export const BookkeepingEntrySchema = z
  .object({
    id: UuidV7Schema,
    kind: EntryKindSchema,
    status: EntryStatusSchema,
    entryDate: IsoDateSchema,
    categoryId: UuidV7Schema,
    categoryName: z.string(),
    counterparty: z.string(),
    method: PaymentMethodSchema,
    amountMinor: EntryAmountSchema,
    description: z.string(),
    clientId: UuidV7Schema.nullable(),
    clientCode: z.string().nullable(),
    clientDisplayName: z.string().nullable(),
    caseId: UuidV7Schema.nullable(),
    caseCode: z.string().nullable(),
    reimbursable: z.boolean(),
    /** The entry this one reverses; set only on a reversal. */
    reversesEntryId: UuidV7Schema.nullable(),
    reversalReason: z.string().nullable(),
    /** The reversal that corrected this entry, when there is one. */
    reversedByEntryId: UuidV7Schema.nullable(),
    receiptCount: z.number().int().min(0),
    createdBy: UuidV7Schema,
    postedAt: z.iso.datetime().nullable(),
    postedBy: UuidV7Schema.nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    version: z.number().int().positive(),
  })
  .strict();
export type BookkeepingEntry = z.infer<typeof BookkeepingEntrySchema>;

export const EntryListQuerySchema = z
  .object({
    kind: EntryKindSchema.optional(),
    status: EntryStatusSchema.optional(),
    categoryId: UuidV7Schema.optional(),
    from: IsoDateSchema.optional(),
    to: IsoDateSchema.optional(),
    cursor: z.string().min(1).max(256).optional(),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(BOOKKEEPING_LIMITS.maxLimit)
      .default(BOOKKEEPING_LIMITS.defaultLimit),
  })
  .strict();
export type EntryListQuery = z.infer<typeof EntryListQuerySchema>;

export const BookkeepingEntryListSchema = z
  .object({
    entries: z.array(BookkeepingEntrySchema),
    nextCursor: z.string().min(1).max(256).nullable(),
  })
  .strict();
export type BookkeepingEntryList = z.infer<typeof BookkeepingEntryListSchema>;

/** Vendor and source suggestions from past entries. */
export const CounterpartySuggestionQuerySchema = z
  .object({
    kind: EntryKindSchema,
    q: z.string().trim().max(BOOKKEEPING_LIMITS.counterpartyMax).default(''),
  })
  .strict();
export const CounterpartySuggestionListSchema = z
  .object({ suggestions: z.array(z.string()) })
  .strict();
export type CounterpartySuggestionList = z.infer<typeof CounterpartySuggestionListSchema>;

// ---------------------------------------------------------------------------
// Fiscal year and period lock (TD-907)
// ---------------------------------------------------------------------------

export const DEFAULT_FISCAL_YEAR_START_MONTH = 7;

export const BookkeepingSettingsUpdateRequestSchema = z
  .object({
    fiscalYearStartMonth: z.number().int().min(1).max(12),
    /** Postings dated on or before this day are refused; `null` removes the lock. */
    lockedThrough: IsoDateSchema.nullable(),
  })
  .strict();
export type BookkeepingSettingsUpdateRequest = z.infer<
  typeof BookkeepingSettingsUpdateRequestSchema
>;

export const BookkeepingSettingsSchema = z
  .object({
    fiscalYearStartMonth: z.number().int().min(1).max(12),
    lockedThrough: IsoDateSchema.nullable(),
    updatedAt: z.iso.datetime(),
    version: z.number().int().positive(),
  })
  .strict();
export type BookkeepingSettings = z.infer<typeof BookkeepingSettingsSchema>;

// ---------------------------------------------------------------------------
// Reports (TD-908, TD-909)
// ---------------------------------------------------------------------------

export const REPORT_RANGES = ['month', 'quarter', 'fiscal_year', 'custom'] as const;
export const BookkeepingRangeKindSchema = z.enum(REPORT_RANGES);
export type BookkeepingRangeKind = z.infer<typeof BookkeepingRangeKindSchema>;

function daysBetween(from: string, to: string): number {
  return (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
}

/** A closed date range. */
export const BookkeepingReportQuerySchema = z
  .object({ from: IsoDateSchema, to: IsoDateSchema })
  .strict()
  .superRefine((value, context) => {
    const days = daysBetween(value.from, value.to);
    if (days < 0) {
      context.addIssue({
        code: 'custom',
        path: ['to'],
        message: 'The end date must be on or after the start date.',
      });
    } else if (days > 3660) {
      context.addIssue({ code: 'custom', path: ['to'], message: 'Choose a shorter date range.' });
    }
  });
export type BookkeepingReportQuery = z.infer<typeof BookkeepingReportQuerySchema>;

export const MonthlySummaryQuerySchema = BookkeepingReportQuerySchema.superRefine(
  (value, context) => {
    const months =
      (Number(value.to.slice(0, 4)) - Number(value.from.slice(0, 4))) * 12 +
      Number(value.to.slice(5, 7)) -
      Number(value.from.slice(5, 7)) +
      1;
    if (months > BOOKKEEPING_LIMITS.monthlySummaryMaxMonths) {
      context.addIssue({
        code: 'custom',
        path: ['to'],
        message: `Choose at most ${String(BOOKKEEPING_LIMITS.monthlySummaryMaxMonths)} months.`,
      });
    }
  },
);

const SignedAmountSchema = z.number().int();

export const ProfitAndLossSchema = z
  .object({
    from: IsoDateSchema,
    to: IsoDateSchema,
    income: z
      .object({
        invoicePaymentsMinor: SignedAmountSchema,
        otherIncomeMinor: SignedAmountSchema,
        totalMinor: SignedAmountSchema,
        /** Other income by category, largest first. */
        otherIncomeByCategory: z.array(
          z
            .object({ categoryId: UuidV7Schema, name: z.string(), amountMinor: SignedAmountSchema })
            .strict(),
        ),
      })
      .strict(),
    expenses: z
      .object({
        totalMinor: SignedAmountSchema,
        byCategory: z.array(
          z
            .object({ categoryId: UuidV7Schema, name: z.string(), amountMinor: SignedAmountSchema })
            .strict(),
        ),
      })
      .strict(),
    netMinor: SignedAmountSchema,
  })
  .strict();
export type ProfitAndLoss = z.infer<typeof ProfitAndLossSchema>;

export const MonthlySummaryRowSchema = z
  .object({
    month: z.string().regex(/^\d{4}-\d{2}$/u),
    invoicePaymentsMinor: SignedAmountSchema,
    otherIncomeMinor: SignedAmountSchema,
    incomeMinor: SignedAmountSchema,
    expensesMinor: SignedAmountSchema,
    netMinor: SignedAmountSchema,
  })
  .strict();
export const MonthlySummarySchema = z
  .object({
    from: IsoDateSchema,
    to: IsoDateSchema,
    months: z.array(MonthlySummaryRowSchema),
    totals: MonthlySummaryRowSchema.omit({ month: true }),
  })
  .strict();
export type MonthlySummary = z.infer<typeof MonthlySummarySchema>;

export const UnbilledReimbursableSchema = z
  .object({
    items: z.array(
      z
        .object({
          entryId: UuidV7Schema,
          entryDate: IsoDateSchema,
          counterparty: z.string(),
          categoryName: z.string(),
          amountMinor: EntryAmountSchema,
          clientId: UuidV7Schema,
          clientCode: z.string(),
          clientDisplayName: z.string(),
          caseId: UuidV7Schema.nullable(),
          caseCode: z.string().nullable(),
        })
        .strict(),
    ),
    totalMinor: SignedAmountSchema,
  })
  .strict();
export type UnbilledReimbursable = z.infer<typeof UnbilledReimbursableSchema>;

export const BOOKKEEPING_REPORT_NAMES = [
  'profit_and_loss',
  'monthly_summary',
  'unbilled_reimbursable',
] as const;
export const BookkeepingReportNameSchema = z.enum(BOOKKEEPING_REPORT_NAMES);
export type BookkeepingReportName = z.infer<typeof BookkeepingReportNameSchema>;

// ---------------------------------------------------------------------------
// Fiscal periods (shared by the API and the screen's quick ranges)
// ---------------------------------------------------------------------------

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** First and last day of the calendar month containing `date`. */
export function monthRangeOf(date: string): { from: string; to: string } {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  return {
    from: `${String(year)}-${pad(month)}-01`,
    to: `${String(year)}-${pad(month)}-${pad(lastDayOfMonth(year, month))}`,
  };
}

/** The calendar quarter containing `date`. */
export function quarterRangeOf(date: string): { from: string; to: string } {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const first = Math.floor((month - 1) / 3) * 3 + 1;
  const last = first + 2;
  return {
    from: `${String(year)}-${pad(first)}-01`,
    to: `${String(year)}-${pad(last)}-${pad(lastDayOfMonth(year, last))}`,
  };
}

/** The fiscal year containing `date`, given the month the year starts in. */
export function fiscalYearRangeOf(date: string, startMonth: number): { from: string; to: string } {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const startYear = month >= startMonth ? year : year - 1;
  const from = `${String(startYear)}-${pad(startMonth)}-01`;
  if (startMonth === 1) {
    return { from, to: `${String(startYear)}-12-31` };
  }
  const endMonth = startMonth - 1;
  return {
    from,
    to: `${String(startYear + 1)}-${pad(endMonth)}-${pad(lastDayOfMonth(startYear + 1, endMonth))}`,
  };
}

/** Calendar months a range touches, as `YYYY-MM`, in order. */
export function monthsInRange(from: string, to: string): string[] {
  const months: string[] = [];
  let year = Number(from.slice(0, 4));
  let month = Number(from.slice(5, 7));
  const endYear = Number(to.slice(0, 4));
  const endMonth = Number(to.slice(5, 7));
  while (year < endYear || (year === endYear && month <= endMonth)) {
    months.push(`${String(year)}-${pad(month)}`);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return months;
}
