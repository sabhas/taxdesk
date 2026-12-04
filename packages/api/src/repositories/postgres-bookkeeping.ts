import type {
  EntryKind,
  EntryStatus,
  PaymentMethod,
  ReceiptContentType,
  StorageProviderType,
} from '@taxdesk/shared';
import type { SqlExecutor, SqlRow } from '@taxdesk/database';
import type {
  CategoryRecord,
  EntryRecord,
  ReceiptRecord,
  SettingsRecord,
} from '../domain/bookkeeping/types.js';
import {
  DuplicateNameError,
  DuplicateReversalError,
  type BookkeepingCategoryRepository,
  type BookkeepingEntryRepository,
  type BookkeepingReceiptRepository,
  type BookkeepingSettingsRepository,
} from './ports.js';

function text(row: SqlRow, key: string): string {
  const value = row[key];
  if (typeof value !== 'string') {
    throw new Error(`Expected a string column "${key}".`);
  }
  return value;
}

function nullableText(row: SqlRow, key: string): string | null {
  const value = row[key];
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new Error(`Expected a nullable string column "${key}".`);
  }
  return value;
}

/** Integer and bigint columns; bigint arrives as a string and must stay a safe integer. */
function integer(row: SqlRow, key: string): number {
  const value = row[key];
  let result: number;
  if (typeof value === 'number') {
    result = value;
  } else if (typeof value === 'bigint') {
    result = Number(value);
  } else if (typeof value === 'string' && /^-?\d+$/u.test(value)) {
    result = Number(value);
  } else {
    throw new Error(`Expected an integer column "${key}".`);
  }
  if (!Number.isSafeInteger(result)) {
    throw new Error(`The integer column "${key}" exceeds the safe integer range.`);
  }
  return result;
}

function iso(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string') {
    return new Date(value).toISOString();
  }
  throw new Error('Expected a timestamp column.');
}

function nullableIso(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

function constraintOf(error: unknown): string | null {
  if (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505'
  ) {
    return String((error as { constraint_name?: unknown }).constraint_name);
  }
  return null;
}

async function guardUnique<T>(
  work: () => Promise<T>,
  map: Readonly<Record<string, () => Error>>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const constraint = constraintOf(error);
    const mapped = constraint === null ? undefined : map[constraint];
    if (mapped !== undefined) {
      throw mapped();
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

function mapCategory(row: SqlRow): CategoryRecord {
  return {
    id: text(row, 'id'),
    kind: text(row, 'kind') as EntryKind,
    name: text(row, 'name'),
    archivedAt: nullableIso(row['archived_at']),
    createdBy: nullableText(row, 'created_by'),
    createdAt: iso(row['created_at']),
    updatedAt: iso(row['updated_at']),
    version: integer(row, 'version'),
  };
}

const CATEGORY_NAME = { bookkeeping_categories_name_key: () => new DuplicateNameError() };

export function createPostgresBookkeepingCategoryRepository(
  executor: SqlExecutor,
): BookkeepingCategoryRepository {
  return {
    create: async (record) => {
      await guardUnique(
        () =>
          executor.query(
            `INSERT INTO bookkeeping_categories (
               id, kind, name, archived_at, created_by, created_at, updated_at, version
             ) VALUES ($1, $2, $3, NULL, $4, $5, $5, 1)`,
            [record.id, record.kind, record.name, record.createdBy, record.createdAt],
          ),
        CATEGORY_NAME,
      );
    },
    findById: async (id) => {
      const rows = await executor.query('SELECT * FROM bookkeeping_categories WHERE id = $1', [id]);
      return rows[0] === undefined ? null : mapCategory(rows[0]);
    },
    list: async (filter) => {
      const rows = await executor.query(
        `SELECT * FROM bookkeeping_categories
         WHERE ($1::text IS NULL OR kind = $1)
           AND ($2 = 'all' OR ($2 = 'active') = (archived_at IS NULL))
         ORDER BY kind, lower(name), id`,
        [filter.kind, filter.state],
      );
      return rows.map(mapCategory);
    },
    rename: async (input) => {
      const rows = await guardUnique(
        () =>
          executor.query(
            `UPDATE bookkeeping_categories
             SET name = $3, updated_at = $4, version = version + 1
             WHERE id = $1 AND version = $2
             RETURNING *`,
            [input.id, input.expectedVersion, input.name, input.at],
          ),
        CATEGORY_NAME,
      );
      return rows[0] === undefined ? null : mapCategory(rows[0]);
    },
    setArchived: async (input) => {
      const rows = await executor.query(
        `UPDATE bookkeeping_categories
         SET archived_at = $3, updated_at = $4, version = version + 1
         WHERE id = $1 AND version = $2
         RETURNING *`,
        [input.id, input.expectedVersion, input.archivedAt, input.at],
      );
      return rows[0] === undefined ? null : mapCategory(rows[0]);
    },
  };
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

const ENTRY_SELECT = `
  SELECT e.*,
         to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date_text,
         bc.name AS category_name,
         cl.client_code AS client_code, cl.display_name AS client_display_name,
         tc.case_code AS case_code,
         (SELECT r.id FROM bookkeeping_entries r WHERE r.reverses_entry_id = e.id) AS reversed_by_entry_id,
         (SELECT count(*) FROM bookkeeping_receipts br WHERE br.entry_id = e.id)::int AS receipt_count
  FROM bookkeeping_entries e
  JOIN bookkeeping_categories bc ON bc.id = e.category_id
  LEFT JOIN clients cl ON cl.id = e.client_id
  LEFT JOIN tax_cases tc ON tc.id = e.case_id`;

function mapEntry(row: SqlRow): EntryRecord {
  return {
    id: text(row, 'id'),
    kind: text(row, 'kind') as EntryKind,
    status: text(row, 'status') as EntryStatus,
    entryDate: text(row, 'entry_date_text'),
    categoryId: text(row, 'category_id'),
    categoryName: text(row, 'category_name'),
    counterparty: text(row, 'counterparty'),
    method: text(row, 'method') as PaymentMethod,
    amountMinor: integer(row, 'amount_minor'),
    description: text(row, 'description'),
    clientId: nullableText(row, 'client_id'),
    clientCode: nullableText(row, 'client_code'),
    clientDisplayName: nullableText(row, 'client_display_name'),
    caseId: nullableText(row, 'case_id'),
    caseCode: nullableText(row, 'case_code'),
    reimbursable: row['reimbursable'] === true,
    reversesEntryId: nullableText(row, 'reverses_entry_id'),
    reversalReason: nullableText(row, 'reversal_reason'),
    reversedByEntryId: nullableText(row, 'reversed_by_entry_id'),
    receiptCount: integer(row, 'receipt_count'),
    createdBy: text(row, 'created_by'),
    postedAt: nullableIso(row['posted_at']),
    postedBy: nullableText(row, 'posted_by'),
    createdAt: iso(row['created_at']),
    updatedAt: iso(row['updated_at']),
    version: integer(row, 'version'),
  };
}

const ENTRY_REVERSAL = { bookkeeping_entries_one_reversal_key: () => new DuplicateReversalError() };

export function createPostgresBookkeepingEntryRepository(
  executor: SqlExecutor,
): BookkeepingEntryRepository {
  const reread = async (id: string): Promise<EntryRecord | null> => {
    const rows = await executor.query(`${ENTRY_SELECT} WHERE e.id = $1`, [id]);
    return rows[0] === undefined ? null : mapEntry(rows[0]);
  };
  return {
    create: async (record) => {
      await guardUnique(
        () =>
          executor.query(
            `INSERT INTO bookkeeping_entries (
               id, kind, status, entry_date, category_id, counterparty, method, amount_minor,
               description, client_id, case_id, reimbursable, reverses_entry_id, reversal_reason,
               created_by, posted_at, posted_by, created_at, updated_at, version
             ) VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
                       $15, $16, $17, $18, $19, $20)`,
            [
              record.id,
              record.kind,
              record.status,
              record.entryDate,
              record.categoryId,
              record.counterparty,
              record.method,
              record.amountMinor,
              record.description,
              record.clientId,
              record.caseId,
              record.reimbursable,
              record.reversesEntryId,
              record.reversalReason,
              record.createdBy,
              record.postedAt,
              record.postedBy,
              record.createdAt,
              record.updatedAt,
              record.version,
            ],
          ),
        ENTRY_REVERSAL,
      );
    },
    findById: async (id) => await reread(id),
    lockById: async (id) => {
      await executor.query('SELECT id FROM bookkeeping_entries WHERE id = $1 FOR UPDATE', [id]);
      return await reread(id);
    },
    findReversalOf: async (id) => {
      const rows = await executor.query(`${ENTRY_SELECT} WHERE e.reverses_entry_id = $1`, [id]);
      return rows[0] === undefined ? null : mapEntry(rows[0]);
    },
    updateDraft: async ({ id, changes, expectedVersion, at }) => {
      const rows = await executor.query(
        `UPDATE bookkeeping_entries
         SET entry_date = $3::date, category_id = $4, counterparty = $5, method = $6,
             amount_minor = $7, description = $8, client_id = $9, case_id = $10,
             reimbursable = $11, updated_at = $12, version = version + 1
         WHERE id = $1 AND version = $2 AND status = 'draft'
         RETURNING id`,
        [
          id,
          expectedVersion,
          changes.entryDate,
          changes.categoryId,
          changes.counterparty,
          changes.method,
          changes.amountMinor,
          changes.description,
          changes.clientId,
          changes.caseId,
          changes.reimbursable,
          at,
        ],
      );
      return rows[0] === undefined ? null : await reread(id);
    },
    deleteDraft: async ({ id, expectedVersion }) => {
      const rows = await executor.query(
        `DELETE FROM bookkeeping_entries
         WHERE id = $1 AND version = $2 AND status = 'draft'
         RETURNING id`,
        [id, expectedVersion],
      );
      return rows[0] !== undefined;
    },
    post: async ({ id, postedBy, expectedVersion, at }) => {
      const rows = await executor.query(
        `UPDATE bookkeeping_entries
         SET status = 'posted', posted_at = $3, posted_by = $4, updated_at = $3,
             version = version + 1
         WHERE id = $1 AND version = $2 AND status = 'draft'
         RETURNING id`,
        [id, expectedVersion, at, postedBy],
      );
      return rows[0] === undefined ? null : await reread(id);
    },
    list: async (filter) => {
      const values: unknown[] = [];
      const bind = (value: unknown): string => {
        values.push(value);
        return `$${String(values.length)}`;
      };
      const where: string[] = [];
      if (filter.kind !== null) {
        where.push(`e.kind = ${bind(filter.kind)}`);
      }
      if (filter.status !== null) {
        where.push(`e.status = ${bind(filter.status)}`);
      }
      if (filter.categoryId !== null) {
        where.push(`e.category_id = ${bind(filter.categoryId)}::uuid`);
      }
      if (filter.from !== null) {
        where.push(`e.entry_date >= ${bind(filter.from)}::date`);
      }
      if (filter.to !== null) {
        where.push(`e.entry_date <= ${bind(filter.to)}::date`);
      }
      if (filter.after !== null) {
        where.push(
          `(e.entry_date, e.id) < (${bind(filter.after.entryDate)}::date, ${bind(filter.after.id)}::uuid)`,
        );
      }
      const rows = await executor.query(
        `${ENTRY_SELECT}
         ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`}
         ORDER BY e.entry_date DESC, e.id DESC
         LIMIT ${bind(filter.limit + 1)}`,
        values,
      );
      const page = rows.slice(0, filter.limit).map(mapEntry);
      return { entries: page, hasMore: rows.length > filter.limit };
    },
    counterpartySuggestions: async ({ kind, prefix, limit }) => {
      const rows = await executor.query(
        `SELECT counterparty, max(created_at) AS latest
         FROM bookkeeping_entries
         WHERE kind = $1 AND ($2 = '' OR lower(counterparty) LIKE lower($2) || '%')
         GROUP BY counterparty
         ORDER BY latest DESC, counterparty
         LIMIT $3`,
        [kind, prefix.replaceAll(/[\\%_]/gu, (match) => `\\${match}`), limit],
      );
      return rows.map((row) => text(row, 'counterparty'));
    },
    totals: async ({ from, to }) => {
      const rows = await executor.query(
        `SELECT to_char(e.entry_date, 'YYYY-MM') AS month, e.kind, e.category_id,
                bc.name AS category_name,
                sum(CASE WHEN e.reverses_entry_id IS NULL THEN e.amount_minor
                         ELSE -e.amount_minor END)::bigint AS amount
         FROM bookkeeping_entries e
         JOIN bookkeeping_categories bc ON bc.id = e.category_id
         WHERE e.status = 'posted' AND e.entry_date BETWEEN $1::date AND $2::date
         GROUP BY 1, 2, 3, 4
         ORDER BY 1, 2, 4`,
        [from, to],
      );
      return rows.map((row) => ({
        month: text(row, 'month'),
        kind: text(row, 'kind') as EntryKind,
        categoryId: text(row, 'category_id'),
        categoryName: text(row, 'category_name'),
        amountMinor: integer(row, 'amount'),
      }));
    },
    unbilledReimbursable: async ({ from, to }) => {
      const rows = await executor.query(
        `SELECT e.id, to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date_text, e.counterparty,
                bc.name AS category_name, e.amount_minor, e.client_id,
                cl.client_code, cl.display_name AS client_display_name,
                e.case_id, tc.case_code
         FROM bookkeeping_entries e
         JOIN bookkeeping_categories bc ON bc.id = e.category_id
         JOIN clients cl ON cl.id = e.client_id
         LEFT JOIN tax_cases tc ON tc.id = e.case_id
         WHERE e.status = 'posted' AND e.kind = 'expense' AND e.reimbursable
           AND e.reverses_entry_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM bookkeeping_entries r WHERE r.reverses_entry_id = e.id)
           AND e.entry_date BETWEEN $1::date AND $2::date
         ORDER BY e.entry_date, e.id`,
        [from, to],
      );
      return rows.map((row) => ({
        entryId: text(row, 'id'),
        entryDate: text(row, 'entry_date_text'),
        counterparty: text(row, 'counterparty'),
        categoryName: text(row, 'category_name'),
        amountMinor: integer(row, 'amount_minor'),
        clientId: text(row, 'client_id'),
        clientCode: text(row, 'client_code'),
        clientDisplayName: text(row, 'client_display_name'),
        caseId: nullableText(row, 'case_id'),
        caseCode: nullableText(row, 'case_code'),
      }));
    },
  };
}

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

function mapReceipt(row: SqlRow): ReceiptRecord {
  return {
    id: text(row, 'id'),
    entryId: text(row, 'entry_id'),
    providerType: text(row, 'provider_type') as StorageProviderType,
    externalItemId: text(row, 'external_item_id'),
    externalDriveId: nullableText(row, 'external_drive_id'),
    fileName: text(row, 'file_name'),
    contentType: text(row, 'content_type') as ReceiptContentType,
    sizeBytes: integer(row, 'size_bytes'),
    uploadedBy: text(row, 'uploaded_by'),
    createdAt: iso(row['created_at']),
  };
}

export function createPostgresBookkeepingReceiptRepository(
  executor: SqlExecutor,
): BookkeepingReceiptRepository {
  return {
    create: async (record) => {
      await executor.query(
        `INSERT INTO bookkeeping_receipts (
           id, entry_id, provider_type, external_item_id, external_drive_id, file_name,
           content_type, size_bytes, uploaded_by, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          record.id,
          record.entryId,
          record.providerType,
          record.externalItemId,
          record.externalDriveId,
          record.fileName,
          record.contentType,
          record.sizeBytes,
          record.uploadedBy,
          record.createdAt,
        ],
      );
    },
    findById: async (id) => {
      const rows = await executor.query('SELECT * FROM bookkeeping_receipts WHERE id = $1', [id]);
      return rows[0] === undefined ? null : mapReceipt(rows[0]);
    },
    listForEntry: async (entryId) => {
      const rows = await executor.query(
        'SELECT * FROM bookkeeping_receipts WHERE entry_id = $1 ORDER BY created_at, id',
        [entryId],
      );
      return rows.map(mapReceipt);
    },
  };
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function mapSettings(row: SqlRow): SettingsRecord {
  return {
    fiscalYearStartMonth: integer(row, 'fiscal_year_start_month'),
    lockedThrough: nullableText(row, 'locked_through_text'),
    updatedAt: iso(row['updated_at']),
    version: integer(row, 'version'),
  };
}

const SETTINGS_SELECT = `SELECT fiscal_year_start_month, updated_at, version,
  to_char(locked_through, 'YYYY-MM-DD') AS locked_through_text
  FROM bookkeeping_settings`;

export function createPostgresBookkeepingSettingsRepository(
  executor: SqlExecutor,
): BookkeepingSettingsRepository {
  const read = async (suffix: string): Promise<SettingsRecord> => {
    const rows = await executor.query(`${SETTINGS_SELECT} WHERE singleton ${suffix}`);
    if (rows[0] === undefined) {
      throw new Error('The bookkeeping settings row is missing.');
    }
    return mapSettings(rows[0]);
  };
  return {
    get: async () => await read(''),
    lock: async () => await read('FOR UPDATE'),
    update: async (input) => {
      const rows = await executor.query(
        `UPDATE bookkeeping_settings
         SET fiscal_year_start_month = $2, locked_through = $3::date, updated_by = $4,
             updated_at = $5, version = version + 1
         WHERE singleton AND version = $1
         RETURNING version`,
        [
          input.expectedVersion,
          input.fiscalYearStartMonth,
          input.lockedThrough,
          input.updatedBy,
          input.at,
        ],
      );
      return rows[0] === undefined ? null : await read('');
    },
  };
}
