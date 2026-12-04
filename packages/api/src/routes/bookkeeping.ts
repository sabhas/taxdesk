import { Hono, type Context } from 'hono';
import {
  BOOKKEEPING_LIMITS,
  BookkeepingCategoryCreateRequestSchema,
  BookkeepingCategoryListQuerySchema,
  BookkeepingCategoryListSchema,
  BookkeepingCategorySchema,
  BookkeepingCategoryUpdateRequestSchema,
  BookkeepingEntryListSchema,
  BookkeepingEntrySchema,
  BookkeepingReceiptListSchema,
  BookkeepingReceiptSchema,
  BookkeepingReportNameSchema,
  BookkeepingReportQuerySchema,
  BookkeepingSettingsSchema,
  BookkeepingSettingsUpdateRequestSchema,
  CounterpartySuggestionListSchema,
  CounterpartySuggestionQuerySchema,
  EntryCreateRequestSchema,
  EntryDraftRequestSchema,
  EntryListQuerySchema,
  EntryReverseRequestSchema,
  MonthlySummaryQuerySchema,
  MonthlySummarySchema,
  ProfitAndLossSchema,
  UnbilledReimbursableSchema,
  UuidSchema,
} from '@taxdesk/shared';
import type { AppEnv } from '../types.js';
import { AuthError, type AuthErrorCode } from '../domain/auth/errors.js';
import { protect } from '../middleware/auth.js';
import {
  parseJsonBody,
  requireIdempotencyKey,
  requireIfMatch,
  setEtag,
} from '../transport/request.js';
import { parseQuery } from './reports.js';

/**
 * Basic bookkeeping (Epic 9, ADR 0015): `/api/v1/bookkeeping/...`. Reading needs
 * `bookkeeping.read`; drafting, posting, categories, and receipts need
 * `bookkeeping.manage`; reversing needs `bookkeeping.reverse`; the fiscal year
 * and the period lock are administrator-only. Posting, reversing, and receipt
 * uploads need an `Idempotency-Key`.
 */
export const bookkeepingRoutes = new Hono<AppEnv>();

const read = () => protect({ access: 'permission', permission: 'bookkeeping.read' });
const manage = () => protect({ access: 'permission', permission: 'bookkeeping.manage' });
const reverse = () => protect({ access: 'permission', permission: 'bookkeeping.reverse' });
const administer = () => protect({ access: 'permission', permission: 'firm.settings.manage' });

function idParam(c: Context<AppEnv>, name: string, code: AuthErrorCode, what: string): string {
  const value = c.req.param(name) ?? '';
  if (!UuidSchema.safeParse(value).success) {
    throw new AuthError(404, code, `The requested ${what} was not found.`);
  }
  return value;
}

const entryId = (c: Context<AppEnv>) =>
  idParam(c, 'entryId', 'BOOKKEEPING_ENTRY_NOT_FOUND', 'entry');
const categoryId = (c: Context<AppEnv>) =>
  idParam(c, 'categoryId', 'BOOKKEEPING_CATEGORY_NOT_FOUND', 'category');
const receiptId = (c: Context<AppEnv>) =>
  idParam(c, 'receiptId', 'BOOKKEEPING_RECEIPT_NOT_FOUND', 'receipt');

function noStore(c: Context<AppEnv>): void {
  c.header('Cache-Control', 'no-store');
}

// ---------------------------------------------------------------------------
// Categories (TD-902)
// ---------------------------------------------------------------------------

bookkeepingRoutes.get('/bookkeeping/categories', read(), async (c) => {
  const query = parseQuery(c, BookkeepingCategoryListQuerySchema);
  const categories = await c
    .get('dependencies')
    .bookkeepingService.listCategories(c.get('actor'), query);
  noStore(c);
  return c.json(BookkeepingCategoryListSchema.parse({ categories }));
});

bookkeepingRoutes.post('/bookkeeping/categories', manage(), async (c) => {
  const request = await parseJsonBody(c, BookkeepingCategoryCreateRequestSchema);
  const category = await c.get('dependencies').bookkeepingService.createCategory({
    actor: c.get('actor'),
    request,
    requestId: c.get('requestId'),
  });
  setEtag(c, category.version);
  return c.json(BookkeepingCategorySchema.parse(category), 201);
});

bookkeepingRoutes.patch('/bookkeeping/categories/:categoryId', manage(), async (c) => {
  const id = categoryId(c);
  const expectedVersion = requireIfMatch(c);
  const request = await parseJsonBody(c, BookkeepingCategoryUpdateRequestSchema);
  const category = await c.get('dependencies').bookkeepingService.renameCategory({
    actor: c.get('actor'),
    id,
    name: request.name,
    expectedVersion,
    requestId: c.get('requestId'),
  });
  setEtag(c, category.version);
  return c.json(BookkeepingCategorySchema.parse(category));
});

for (const [action, archived] of [
  ['archive', true],
  ['restore', false],
] as const) {
  bookkeepingRoutes.post(`/bookkeeping/categories/:categoryId/${action}`, manage(), async (c) => {
    const id = categoryId(c);
    const expectedVersion = requireIfMatch(c);
    const category = await c.get('dependencies').bookkeepingService.setCategoryArchived({
      actor: c.get('actor'),
      id,
      archived,
      expectedVersion,
      requestId: c.get('requestId'),
    });
    setEtag(c, category.version);
    return c.json(BookkeepingCategorySchema.parse(category));
  });
}

// ---------------------------------------------------------------------------
// Settings (TD-907)
// ---------------------------------------------------------------------------

bookkeepingRoutes.get('/bookkeeping/settings', read(), async (c) => {
  const settings = await c.get('dependencies').bookkeepingService.getSettings(c.get('actor'));
  setEtag(c, settings.version);
  noStore(c);
  return c.json(BookkeepingSettingsSchema.parse(settings));
});

bookkeepingRoutes.patch('/bookkeeping/settings', administer(), async (c) => {
  const expectedVersion = requireIfMatch(c);
  const request = await parseJsonBody(c, BookkeepingSettingsUpdateRequestSchema);
  const settings = await c.get('dependencies').bookkeepingService.updateSettings({
    actor: c.get('actor'),
    request,
    expectedVersion,
    requestId: c.get('requestId'),
  });
  setEtag(c, settings.version);
  return c.json(BookkeepingSettingsSchema.parse(settings));
});

// ---------------------------------------------------------------------------
// Entries (TD-903, TD-905, TD-906)
// ---------------------------------------------------------------------------

bookkeepingRoutes.get('/bookkeeping/entries', read(), async (c) => {
  const query = parseQuery(c, EntryListQuerySchema);
  const list = await c.get('dependencies').bookkeepingService.listEntries(c.get('actor'), query);
  noStore(c);
  return c.json(BookkeepingEntryListSchema.parse(list));
});

bookkeepingRoutes.get('/bookkeeping/counterparties', read(), async (c) => {
  const query = parseQuery(c, CounterpartySuggestionQuerySchema);
  const suggestions = await c
    .get('dependencies')
    .bookkeepingService.suggestCounterparties(c.get('actor'), query.kind, query.q);
  noStore(c);
  return c.json(CounterpartySuggestionListSchema.parse({ suggestions }));
});

bookkeepingRoutes.post('/bookkeeping/entries', manage(), async (c) => {
  const request = await parseJsonBody(c, EntryCreateRequestSchema);
  const entry = await c.get('dependencies').bookkeepingService.createDraft({
    actor: c.get('actor'),
    request,
    requestId: c.get('requestId'),
  });
  setEtag(c, entry.version);
  return c.json(BookkeepingEntrySchema.parse(entry), 201);
});

bookkeepingRoutes.get('/bookkeeping/entries/:entryId', read(), async (c) => {
  const entry = await c.get('dependencies').bookkeepingService.getEntry(c.get('actor'), entryId(c));
  setEtag(c, entry.version);
  noStore(c);
  return c.json(BookkeepingEntrySchema.parse(entry));
});

bookkeepingRoutes.patch('/bookkeeping/entries/:entryId', manage(), async (c) => {
  const id = entryId(c);
  const expectedVersion = requireIfMatch(c);
  const request = await parseJsonBody(c, EntryDraftRequestSchema);
  const entry = await c.get('dependencies').bookkeepingService.updateDraft({
    actor: c.get('actor'),
    id,
    request,
    expectedVersion,
    requestId: c.get('requestId'),
  });
  setEtag(c, entry.version);
  return c.json(BookkeepingEntrySchema.parse(entry));
});

bookkeepingRoutes.delete('/bookkeeping/entries/:entryId', manage(), async (c) => {
  const id = entryId(c);
  const expectedVersion = requireIfMatch(c);
  await c.get('dependencies').bookkeepingService.deleteDraft({
    actor: c.get('actor'),
    id,
    expectedVersion,
    requestId: c.get('requestId'),
  });
  return c.body(null, 204);
});

bookkeepingRoutes.post('/bookkeeping/entries/:entryId/post', manage(), async (c) => {
  const id = entryId(c);
  const expectedVersion = requireIfMatch(c);
  const idempotencyKey = requireIdempotencyKey(c);
  const { value } = await c.get('dependencies').bookkeepingService.postEntry({
    actor: c.get('actor'),
    id,
    expectedVersion,
    idempotencyKey,
    requestId: c.get('requestId'),
  });
  setEtag(c, value.version);
  return c.json(BookkeepingEntrySchema.parse(value));
});

bookkeepingRoutes.post('/bookkeeping/entries/:entryId/reverse', reverse(), async (c) => {
  const id = entryId(c);
  const idempotencyKey = requireIdempotencyKey(c);
  const request = await parseJsonBody(c, EntryReverseRequestSchema);
  const { value } = await c.get('dependencies').bookkeepingService.reverseEntry({
    actor: c.get('actor'),
    id,
    request,
    idempotencyKey,
    requestId: c.get('requestId'),
  });
  setEtag(c, value.version);
  return c.json(BookkeepingEntrySchema.parse(value), 201);
});

// ---------------------------------------------------------------------------
// Receipts (TD-904)
// ---------------------------------------------------------------------------

bookkeepingRoutes.get('/bookkeeping/entries/:entryId/receipts', read(), async (c) => {
  const receipts = await c
    .get('dependencies')
    .bookkeepingService.listReceipts(c.get('actor'), entryId(c));
  noStore(c);
  return c.json(BookkeepingReceiptListSchema.parse({ receipts }));
});

/** Reads the raw file body, refusing anything over the limit before and after reading. */
async function receiptBody(c: Context<AppEnv>): Promise<Uint8Array> {
  const tooLarge = new AuthError(413, 'DOCUMENT_TOO_LARGE', 'The receipt is larger than 4 MB.');
  const declared = Number(c.req.header('Content-Length') ?? '0');
  if (Number.isFinite(declared) && declared > BOOKKEEPING_LIMITS.receiptMaxBytes) {
    throw tooLarge;
  }
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.length > BOOKKEEPING_LIMITS.receiptMaxBytes) {
    throw tooLarge;
  }
  return bytes;
}

bookkeepingRoutes.post('/bookkeeping/entries/:entryId/receipts', manage(), async (c) => {
  const id = entryId(c);
  const idempotencyKey = requireIdempotencyKey(c);
  const fileName = c.req.query('fileName') ?? '';
  const bytes = await receiptBody(c);
  const { value } = await c.get('dependencies').bookkeepingService.addReceipt({
    actor: c.get('actor'),
    entryId: id,
    fileName,
    bytes,
    idempotencyKey,
    requestId: c.get('requestId'),
  });
  return c.json(BookkeepingReceiptSchema.parse(value), 201);
});

bookkeepingRoutes.get('/bookkeeping/entries/:entryId/receipts/:receiptId', read(), async (c) => {
  const { fileName, contentType, download } = await c
    .get('dependencies')
    .bookkeepingService.downloadReceipt({
      actor: c.get('actor'),
      entryId: entryId(c),
      receiptId: receiptId(c),
      requestId: c.get('requestId'),
    });
  c.header('Content-Type', contentType);
  c.header('Content-Disposition', `attachment; filename="${fileName.replaceAll('"', '')}"`);
  c.header('Cache-Control', 'private, no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Content-Security-Policy', 'sandbox');
  if (download.sizeBytes !== null) {
    c.header('Content-Length', String(download.sizeBytes));
  }
  return c.body(download.body, 200);
});

// ---------------------------------------------------------------------------
// Reports (TD-908, TD-909)
// ---------------------------------------------------------------------------

bookkeepingRoutes.get('/bookkeeping/reports/profit-and-loss', read(), async (c) => {
  const query = parseQuery(c, BookkeepingReportQuerySchema);
  const report = await c
    .get('dependencies')
    .bookkeepingService.profitAndLoss(c.get('actor'), query);
  noStore(c);
  return c.json(ProfitAndLossSchema.parse(report));
});

bookkeepingRoutes.get('/bookkeeping/reports/monthly-summary', read(), async (c) => {
  const query = parseQuery(c, MonthlySummaryQuerySchema);
  const report = await c
    .get('dependencies')
    .bookkeepingService.monthlySummary(c.get('actor'), query);
  noStore(c);
  return c.json(MonthlySummarySchema.parse(report));
});

bookkeepingRoutes.get('/bookkeeping/reports/unbilled-reimbursable', read(), async (c) => {
  const query = parseQuery(c, BookkeepingReportQuerySchema);
  const report = await c
    .get('dependencies')
    .bookkeepingService.unbilledReimbursable(c.get('actor'), query);
  noStore(c);
  return c.json(UnbilledReimbursableSchema.parse(report));
});

bookkeepingRoutes.get('/bookkeeping/reports/:report/export.csv', read(), async (c) => {
  const report = BookkeepingReportNameSchema.safeParse(c.req.param('report').replaceAll('-', '_'));
  if (!report.success) {
    throw new AuthError(404, 'BOOKKEEPING_ENTRY_NOT_FOUND', 'The requested report was not found.');
  }
  const query = parseQuery(
    c,
    report.data === 'monthly_summary' ? MonthlySummaryQuerySchema : BookkeepingReportQuerySchema,
  );
  const exported = await c.get('dependencies').bookkeepingService.exportReport({
    actor: c.get('actor'),
    report: report.data,
    from: query.from,
    to: query.to,
    requestId: c.get('requestId'),
  });
  c.header('Content-Type', 'text/csv; charset=utf-8');
  c.header('Content-Disposition', `attachment; filename="${exported.fileName}"`);
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  return c.body(exported.csv);
});
