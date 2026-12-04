import {
  BookkeepingCategoryListSchema,
  BookkeepingCategorySchema,
  BookkeepingEntryListSchema,
  BookkeepingEntrySchema,
  BookkeepingReceiptListSchema,
  BookkeepingReceiptSchema,
  BookkeepingSettingsSchema,
  CounterpartySuggestionListSchema,
  MonthlySummarySchema,
  ProfitAndLossSchema,
  UnbilledReimbursableSchema,
  type BookkeepingCategory,
  type BookkeepingCategoryCreateRequest,
  type BookkeepingCategoryList,
  type BookkeepingEntry,
  type BookkeepingEntryList,
  type BookkeepingReceipt,
  type BookkeepingReceiptList,
  type BookkeepingReportName,
  type BookkeepingSettings,
  type BookkeepingSettingsUpdateRequest,
  type CounterpartySuggestionList,
  type EntryCreateRequest,
  type EntryDraftRequest,
  type EntryKind,
  type EntryStatus,
  type MonthlySummary,
  type ProfitAndLoss,
  type UnbilledReimbursable,
} from '@taxdesk/shared';
import { apiRequest, apiRequestVoid } from './api-client.js';

/**
 * Basic bookkeeping clients (Epic 9). The API enforces every rule and computes
 * every report total; these only shape requests. Posting, reversing, and
 * receipt uploads take an idempotency key that the caller keeps for the life
 * of one action, so a retry returns the original outcome.
 */

function read(signal: AbortSignal | undefined) {
  return { sessionScoped: true, ...(signal === undefined ? {} : { signal }) } as const;
}

function query(values: Readonly<Record<string, string | number | undefined>>): string {
  const parameters = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && value !== '') {
      parameters.set(name, String(value));
    }
  }
  return parameters.toString();
}

const BASE = '/api/v1/bookkeeping';

function entryUrl(id: string, suffix = ''): string {
  return `${BASE}/entries/${encodeURIComponent(id)}${suffix}`;
}

// Categories

export async function listBookkeepingCategories(
  filters: { kind?: EntryKind; state?: 'active' | 'archived' | 'all' } = {},
  signal?: AbortSignal,
): Promise<BookkeepingCategoryList> {
  return await apiRequest(
    `${BASE}/categories?${query({ ...filters })}`,
    BookkeepingCategoryListSchema,
    read(signal),
  );
}

export async function createBookkeepingCategory(
  request: BookkeepingCategoryCreateRequest,
): Promise<BookkeepingCategory> {
  return await apiRequest(`${BASE}/categories`, BookkeepingCategorySchema, {
    method: 'POST',
    body: request,
    sessionScoped: true,
  });
}

export async function renameBookkeepingCategory(
  id: string,
  name: string,
  version: number,
): Promise<BookkeepingCategory> {
  return await apiRequest(
    `${BASE}/categories/${encodeURIComponent(id)}`,
    BookkeepingCategorySchema,
    {
      method: 'PATCH',
      body: { name },
      ifMatch: version,
      sessionScoped: true,
    },
  );
}

export async function setBookkeepingCategoryArchived(
  id: string,
  archived: boolean,
  version: number,
): Promise<BookkeepingCategory> {
  return await apiRequest(
    `${BASE}/categories/${encodeURIComponent(id)}/${archived ? 'archive' : 'restore'}`,
    BookkeepingCategorySchema,
    { method: 'POST', ifMatch: version, sessionScoped: true },
  );
}

// Entries

export interface EntryFilters {
  readonly kind: EntryKind;
  readonly status?: EntryStatus;
  readonly categoryId?: string;
  readonly from?: string;
  readonly to?: string;
  readonly limit?: number;
  readonly cursor?: string | null;
}

export async function listBookkeepingEntries(
  filters: EntryFilters,
  signal?: AbortSignal,
): Promise<BookkeepingEntryList> {
  const { cursor, ...rest } = filters;
  return await apiRequest(
    `${BASE}/entries?${query({ ...rest, cursor: cursor ?? undefined })}`,
    BookkeepingEntryListSchema,
    read(signal),
  );
}

export async function getBookkeepingEntry(
  id: string,
  signal?: AbortSignal,
): Promise<BookkeepingEntry> {
  return await apiRequest(entryUrl(id), BookkeepingEntrySchema, read(signal));
}

export async function suggestCounterparties(
  kind: EntryKind,
  q: string,
  signal?: AbortSignal,
): Promise<CounterpartySuggestionList> {
  return await apiRequest(
    `${BASE}/counterparties?${query({ kind, q })}`,
    CounterpartySuggestionListSchema,
    read(signal),
  );
}

export async function createBookkeepingDraft(
  request: EntryCreateRequest,
): Promise<BookkeepingEntry> {
  return await apiRequest(`${BASE}/entries`, BookkeepingEntrySchema, {
    method: 'POST',
    body: request,
    sessionScoped: true,
  });
}

export async function updateBookkeepingDraft(
  id: string,
  request: EntryDraftRequest,
  version: number,
): Promise<BookkeepingEntry> {
  return await apiRequest(entryUrl(id), BookkeepingEntrySchema, {
    method: 'PATCH',
    body: request,
    ifMatch: version,
    sessionScoped: true,
  });
}

export async function deleteBookkeepingDraft(id: string, version: number): Promise<void> {
  await apiRequestVoid(entryUrl(id), { method: 'DELETE', ifMatch: version, sessionScoped: true });
}

export async function postBookkeepingEntry(
  id: string,
  version: number,
  idempotencyKey: string,
): Promise<BookkeepingEntry> {
  return await apiRequest(entryUrl(id, '/post'), BookkeepingEntrySchema, {
    method: 'POST',
    ifMatch: version,
    idempotencyKey,
    sessionScoped: true,
  });
}

export async function reverseBookkeepingEntry(
  id: string,
  reason: string,
  idempotencyKey: string,
): Promise<BookkeepingEntry> {
  return await apiRequest(entryUrl(id, '/reverse'), BookkeepingEntrySchema, {
    method: 'POST',
    body: { reason },
    idempotencyKey,
    sessionScoped: true,
  });
}

// Receipts

export async function listBookkeepingReceipts(
  entryId: string,
  signal?: AbortSignal,
): Promise<BookkeepingReceiptList> {
  return await apiRequest(
    entryUrl(entryId, '/receipts'),
    BookkeepingReceiptListSchema,
    read(signal),
  );
}

export async function uploadBookkeepingReceipt(
  entryId: string,
  file: File,
  idempotencyKey: string,
): Promise<BookkeepingReceipt> {
  return await apiRequest(
    entryUrl(entryId, `/receipts?${query({ fileName: file.name })}`),
    BookkeepingReceiptSchema,
    { method: 'POST', rawBody: file, idempotencyKey, sessionScoped: true },
  );
}

/** Same-origin download link; the API rechecks the permission and audits each download. */
export function receiptDownloadUrl(entryId: string, receipt: BookkeepingReceipt): string {
  return entryUrl(entryId, `/receipts/${encodeURIComponent(receipt.id)}`);
}

// Settings

export async function getBookkeepingSettings(signal?: AbortSignal): Promise<BookkeepingSettings> {
  return await apiRequest(`${BASE}/settings`, BookkeepingSettingsSchema, read(signal));
}

export async function updateBookkeepingSettings(
  request: BookkeepingSettingsUpdateRequest,
  version: number,
): Promise<BookkeepingSettings> {
  return await apiRequest(`${BASE}/settings`, BookkeepingSettingsSchema, {
    method: 'PATCH',
    body: request,
    ifMatch: version,
    sessionScoped: true,
  });
}

// Reports

export interface ReportRange {
  readonly from: string;
  readonly to: string;
}

export async function getProfitAndLoss(
  range: ReportRange,
  signal?: AbortSignal,
): Promise<ProfitAndLoss> {
  return await apiRequest(
    `${BASE}/reports/profit-and-loss?${query({ ...range })}`,
    ProfitAndLossSchema,
    read(signal),
  );
}

export async function getMonthlySummary(
  range: ReportRange,
  signal?: AbortSignal,
): Promise<MonthlySummary> {
  return await apiRequest(
    `${BASE}/reports/monthly-summary?${query({ ...range })}`,
    MonthlySummarySchema,
    read(signal),
  );
}

export async function getUnbilledReimbursable(
  range: ReportRange,
  signal?: AbortSignal,
): Promise<UnbilledReimbursable> {
  return await apiRequest(
    `${BASE}/reports/unbilled-reimbursable?${query({ ...range })}`,
    UnbilledReimbursableSchema,
    read(signal),
  );
}

export function bookkeepingReportCsvUrl(report: BookkeepingReportName, range: ReportRange): string {
  return `${BASE}/reports/${report.replaceAll('_', '-')}/export.csv?${query({ ...range })}`;
}
