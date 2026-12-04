import {
  SalesTaxJobDetailSchema,
  type SalesTaxJobStatus,
  type SalesTaxJobTrigger,
} from '@taxdesk/shared';
import type { SqlExecutor, SqlRow } from '@taxdesk/database';
import type { SalesTaxJobRunRecord, SalesTaxSettingsRecord } from '../domain/sales-tax/types.js';
import type { SalesTaxRepository } from './ports.js';

function nullableText(row: SqlRow, key: string): string | null {
  const value = row[key];
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new Error(`Expected a text column "${key}".`);
  }
  return value;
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

function integer(row: SqlRow, key: string): number {
  const value = row[key];
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string' && /^\d+$/u.test(value)) {
    return Number(value);
  }
  throw new Error(`Expected an integer column "${key}".`);
}

function mapSettings(row: SqlRow): SalesTaxSettingsRecord {
  return {
    gstServiceTypeId: nullableText(row, 'gst_service_type_id'),
    pstServiceTypeId: nullableText(row, 'pst_service_type_id'),
    updatedBy: nullableText(row, 'updated_by'),
    updatedAt: iso(row['updated_at']),
    version: integer(row, 'version'),
  };
}

function mapRun(row: SqlRow): SalesTaxJobRunRecord {
  const details: unknown =
    typeof row['details'] === 'string' ? JSON.parse(row['details']) : row['details'];
  return {
    id: String(row['id']),
    trigger: String(row['trigger']) as SalesTaxJobTrigger,
    taxPeriod: String(row['tax_period_text']),
    status: String(row['status']) as SalesTaxJobStatus,
    startedAt: iso(row['started_at']),
    finishedAt: iso(row['finished_at']),
    createdCount: integer(row, 'created_count'),
    skippedCount: integer(row, 'skipped_count'),
    failedCount: integer(row, 'failed_count'),
    details: SalesTaxJobDetailSchema.array().parse(details),
    requestedBy: nullableText(row, 'requested_by'),
    requestId: String(row['request_id']),
  };
}

const RUN_SELECT = `SELECT r.*, to_char(r.tax_period, 'YYYY-MM') AS tax_period_text
  FROM sales_tax_job_runs r`;

export function createPostgresSalesTaxRepository(executor: SqlExecutor): SalesTaxRepository {
  return {
    getSettings: async () => {
      const rows = await executor.query('SELECT * FROM sales_tax_settings WHERE singleton');
      const row = rows[0];
      if (row === undefined) {
        // Migration 0018 inserts the single row.
        throw new Error('The sales tax settings row is missing.');
      }
      return mapSettings(row);
    },
    updateSettings: async (input) => {
      const rows = await executor.query(
        `UPDATE sales_tax_settings
         SET gst_service_type_id = $2, pst_service_type_id = $3, updated_by = $4,
             updated_at = $5, version = version + 1
         WHERE singleton AND version = $1
         RETURNING *`,
        [
          input.expectedVersion,
          input.gstServiceTypeId,
          input.pstServiceTypeId,
          input.updatedBy,
          input.at,
        ],
      );
      return rows[0] === undefined ? null : mapSettings(rows[0]);
    },
    insertRun: async (record) => {
      await executor.query(
        `INSERT INTO sales_tax_job_runs (
           id, trigger, tax_period, status, started_at, finished_at, created_count,
           skipped_count, failed_count, details, requested_by, request_id
         ) VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10::text::jsonb, $11, $12)`,
        [
          record.id,
          record.trigger,
          `${record.taxPeriod}-01`,
          record.status,
          record.startedAt,
          record.finishedAt,
          record.createdCount,
          record.skippedCount,
          record.failedCount,
          JSON.stringify(record.details),
          record.requestedBy,
          record.requestId,
        ],
      );
    },
    findRun: async (id) => {
      const rows = await executor.query(`${RUN_SELECT} WHERE r.id = $1`, [id]);
      return rows[0] === undefined ? null : mapRun(rows[0]);
    },
    listRuns: async (limit) => {
      const rows = await executor.query(
        `${RUN_SELECT} ORDER BY r.started_at DESC, r.id DESC LIMIT $1`,
        [limit],
      );
      return rows.map(mapRun);
    },
    lastSucceededAt: async () => {
      const rows = await executor.query(
        `SELECT max(finished_at) AS finished_at FROM sales_tax_job_runs WHERE status = 'succeeded'`,
      );
      const value = rows[0]?.['finished_at'];
      return value === null || value === undefined ? null : iso(value);
    },
  };
}
