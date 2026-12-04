/* eslint-disable @typescript-eslint/require-await -- in-memory fakes implement async repository ports synchronously */
import type { SalesTaxJobRunRecord, SalesTaxSettingsRecord } from '../domain/sales-tax/types.js';
import type { SalesTaxRepository } from './ports.js';

export interface InMemorySalesTaxState {
  salesTaxSettings: SalesTaxSettingsRecord;
  salesTaxJobRuns: SalesTaxJobRunRecord[];
}

/**
 * The test catalog starts empty, so unlike migration 0018 (which maps the
 * seeded STR Original and PSTR services) both registrations start unmapped.
 */
export function createInMemorySalesTaxState(): InMemorySalesTaxState {
  return {
    salesTaxSettings: {
      gstServiceTypeId: null,
      pstServiceTypeId: null,
      updatedBy: null,
      updatedAt: new Date(0).toISOString(),
      version: 1,
    },
    salesTaxJobRuns: [],
  };
}

function copyRun(record: SalesTaxJobRunRecord): SalesTaxJobRunRecord {
  return { ...record, details: record.details.map((detail) => ({ ...detail })) };
}

export function createInMemorySalesTaxRepository(state: InMemorySalesTaxState): SalesTaxRepository {
  return {
    getSettings: async () => ({ ...state.salesTaxSettings }),
    updateSettings: async (input) => {
      if (state.salesTaxSettings.version !== input.expectedVersion) {
        return null;
      }
      state.salesTaxSettings = {
        gstServiceTypeId: input.gstServiceTypeId,
        pstServiceTypeId: input.pstServiceTypeId,
        updatedBy: input.updatedBy,
        updatedAt: input.at,
        version: state.salesTaxSettings.version + 1,
      };
      return { ...state.salesTaxSettings };
    },
    insertRun: async (record) => {
      if (state.salesTaxJobRuns.some((run) => run.id === record.id)) {
        throw new Error('Table sales_tax_job_runs is append-only');
      }
      state.salesTaxJobRuns.push(copyRun(record));
    },
    findRun: async (id) => {
      const run = state.salesTaxJobRuns.find((candidate) => candidate.id === id);
      return run === undefined ? null : copyRun(run);
    },
    listRuns: async (limit) =>
      [...state.salesTaxJobRuns]
        .sort((left, right) =>
          left.startedAt === right.startedAt
            ? right.id.localeCompare(left.id)
            : right.startedAt.localeCompare(left.startedAt),
        )
        .slice(0, limit)
        .map(copyRun),
    lastSucceededAt: async () =>
      state.salesTaxJobRuns
        .filter((run) => run.status === 'succeeded')
        .map((run) => run.finishedAt)
        .sort()
        .at(-1) ?? null,
  };
}
