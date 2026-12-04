/* eslint-disable @typescript-eslint/require-await -- in-memory fakes implement async repository ports synchronously */
import type { ClientRecord } from '../domain/clients/types.js';
import type { TaxCaseRecord } from '../domain/cases/types.js';
import type {
  CategoryRecord,
  EntryRecord,
  EntryTotalRow,
  EntryWrite,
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

export interface InMemoryBookkeepingState {
  bookkeepingCategories: Map<string, CategoryRecord>;
  bookkeepingEntries: Map<string, EntryWrite>;
  bookkeepingReceipts: ReceiptRecord[];
  bookkeepingSettings: SettingsRecord;
}

/** The categories migration 0017 seeds, with the same IDs. */
const SEED_EXPENSE = [
  'Rent',
  'Salaries',
  'Utilities',
  'Software and subscriptions',
  'Government fees',
  'Bank charges',
  'Office supplies',
  'Travel and conveyance',
  'Professional fees',
  'Other expenses',
];
const SEED_INCOME = ['Consultation', 'Commission', 'Interest', 'Other income'];

export function createInMemoryBookkeepingState(): InMemoryBookkeepingState {
  const at = new Date(0).toISOString();
  const categories = new Map<string, CategoryRecord>();
  const seed = (kind: 'expense' | 'income', names: string[], base: number): void => {
    names.forEach((name, index) => {
      const id = `019ab3f1-0000-7000-8000-${String(20000 + base + index + 1).padStart(12, '0')}`;
      categories.set(id, {
        id,
        kind,
        name,
        archivedAt: null,
        createdBy: null,
        createdAt: at,
        updatedAt: at,
        version: 1,
      });
    });
  };
  seed('expense', SEED_EXPENSE, 0);
  seed('income', SEED_INCOME, 100);
  return {
    bookkeepingCategories: categories,
    bookkeepingEntries: new Map(),
    bookkeepingReceipts: [],
    bookkeepingSettings: {
      fiscalYearStartMonth: 7,
      lockedThrough: null,
      updatedAt: at,
      version: 1,
    },
  };
}

interface JoinState {
  readonly clients: Map<string, ClientRecord>;
  readonly cases: Map<string, TaxCaseRecord>;
}

export function createInMemoryBookkeepingCategoryRepository(
  state: InMemoryBookkeepingState,
): BookkeepingCategoryRepository {
  const assertUniqueName = (candidate: CategoryRecord): void => {
    for (const existing of state.bookkeepingCategories.values()) {
      if (
        existing.id !== candidate.id &&
        existing.kind === candidate.kind &&
        existing.name.toLowerCase() === candidate.name.toLowerCase()
      ) {
        throw new DuplicateNameError();
      }
    }
  };
  const write = (
    id: string,
    expectedVersion: number,
    at: string,
    patch: Partial<CategoryRecord>,
  ): CategoryRecord | null => {
    const current = state.bookkeepingCategories.get(id);
    if (current?.version !== expectedVersion) {
      return null;
    }
    const next: CategoryRecord = {
      ...current,
      ...patch,
      updatedAt: at,
      version: current.version + 1,
    };
    assertUniqueName(next);
    state.bookkeepingCategories.set(id, next);
    return { ...next };
  };
  return {
    create: async (record) => {
      assertUniqueName(record);
      state.bookkeepingCategories.set(record.id, { ...record });
    },
    findById: async (id) => {
      const found = state.bookkeepingCategories.get(id);
      return found === undefined ? null : { ...found };
    },
    list: async (filter) =>
      [...state.bookkeepingCategories.values()]
        .filter(
          (record) =>
            (filter.kind === null || record.kind === filter.kind) &&
            (filter.state === 'all' ||
              (filter.state === 'active') === (record.archivedAt === null)),
        )
        .sort(
          (left, right) =>
            left.kind.localeCompare(right.kind) ||
            left.name.toLowerCase().localeCompare(right.name.toLowerCase()) ||
            left.id.localeCompare(right.id),
        )
        .map((record) => ({ ...record })),
    rename: async ({ id, name, expectedVersion, at }) => write(id, expectedVersion, at, { name }),
    setArchived: async ({ id, archivedAt, expectedVersion, at }) =>
      write(id, expectedVersion, at, { archivedAt }),
  };
}

export function createInMemoryBookkeepingEntryRepository(
  state: InMemoryBookkeepingState,
  joins: JoinState,
): BookkeepingEntryRepository {
  const reversalOf = (id: string): EntryWrite | undefined =>
    [...state.bookkeepingEntries.values()].find((entry) => entry.reversesEntryId === id);
  const hydrate = (entry: EntryWrite): EntryRecord => {
    const category = state.bookkeepingCategories.get(entry.categoryId);
    const client = entry.clientId === null ? undefined : joins.clients.get(entry.clientId);
    const taxCase = entry.caseId === null ? undefined : joins.cases.get(entry.caseId);
    return {
      ...entry,
      categoryName: category?.name ?? '',
      clientCode: client?.clientCode ?? null,
      clientDisplayName: client?.displayName ?? null,
      caseCode: taxCase?.caseCode ?? null,
      reversedByEntryId: reversalOf(entry.id)?.id ?? null,
      receiptCount: state.bookkeepingReceipts.filter((receipt) => receipt.entryId === entry.id)
        .length,
    };
  };
  const read = (id: string): EntryRecord | null => {
    const found = state.bookkeepingEntries.get(id);
    return found === undefined ? null : hydrate(found);
  };
  const signed = (entry: EntryWrite): number =>
    entry.reversesEntryId === null ? entry.amountMinor : -entry.amountMinor;
  return {
    create: async (record) => {
      if (record.reversesEntryId !== null) {
        const original = state.bookkeepingEntries.get(record.reversesEntryId);
        if (original?.status !== 'posted' || original.reversesEntryId !== null) {
          throw new Error('Only a posted entry that is not itself a reversal can be reversed.');
        }
        if (reversalOf(original.id) !== undefined) {
          throw new DuplicateReversalError();
        }
      }
      state.bookkeepingEntries.set(record.id, { ...record });
    },
    findById: async (id) => read(id),
    lockById: async (id) => read(id),
    findReversalOf: async (id) => {
      const found = reversalOf(id);
      return found === undefined ? null : hydrate(found);
    },
    updateDraft: async ({ id, changes, expectedVersion, at }) => {
      const current = state.bookkeepingEntries.get(id);
      if (current?.version !== expectedVersion || current.status !== 'draft') {
        return null;
      }
      state.bookkeepingEntries.set(id, {
        ...current,
        ...changes,
        updatedAt: at,
        version: current.version + 1,
      });
      return read(id);
    },
    deleteDraft: async ({ id, expectedVersion }) => {
      const current = state.bookkeepingEntries.get(id);
      if (current?.version !== expectedVersion || current.status !== 'draft') {
        return false;
      }
      state.bookkeepingEntries.delete(id);
      return true;
    },
    post: async ({ id, postedBy, expectedVersion, at }) => {
      const current = state.bookkeepingEntries.get(id);
      if (current?.version !== expectedVersion || current.status !== 'draft') {
        return null;
      }
      state.bookkeepingEntries.set(id, {
        ...current,
        status: 'posted',
        postedAt: at,
        postedBy,
        updatedAt: at,
        version: current.version + 1,
      });
      return read(id);
    },
    list: async (filter) => {
      const matches = [...state.bookkeepingEntries.values()]
        .filter(
          (entry) =>
            (filter.kind === null || entry.kind === filter.kind) &&
            (filter.status === null || entry.status === filter.status) &&
            (filter.categoryId === null || entry.categoryId === filter.categoryId) &&
            (filter.from === null || entry.entryDate >= filter.from) &&
            (filter.to === null || entry.entryDate <= filter.to) &&
            (filter.after === null ||
              entry.entryDate < filter.after.entryDate ||
              (entry.entryDate === filter.after.entryDate && entry.id < filter.after.id)),
        )
        .sort(
          (left, right) =>
            right.entryDate.localeCompare(left.entryDate) || right.id.localeCompare(left.id),
        );
      return {
        entries: matches.slice(0, filter.limit).map(hydrate),
        hasMore: matches.length > filter.limit,
      };
    },
    counterpartySuggestions: async ({ kind, prefix, limit }) => {
      const latest = new Map<string, string>();
      for (const entry of state.bookkeepingEntries.values()) {
        if (
          entry.kind === kind &&
          entry.counterparty.toLowerCase().startsWith(prefix.toLowerCase())
        ) {
          const seen = latest.get(entry.counterparty);
          if (seen === undefined || seen < entry.createdAt) {
            latest.set(entry.counterparty, entry.createdAt);
          }
        }
      }
      return [...latest.entries()]
        .sort((left, right) => right[1].localeCompare(left[1]) || left[0].localeCompare(right[0]))
        .slice(0, limit)
        .map(([name]) => name);
    },
    totals: async ({ from, to }) => {
      const groups = new Map<string, EntryTotalRow>();
      for (const entry of state.bookkeepingEntries.values()) {
        if (entry.status !== 'posted' || entry.entryDate < from || entry.entryDate > to) {
          continue;
        }
        const month = entry.entryDate.slice(0, 7);
        const key = `${month}|${entry.kind}|${entry.categoryId}`;
        const existing = groups.get(key);
        groups.set(key, {
          month,
          kind: entry.kind,
          categoryId: entry.categoryId,
          categoryName: state.bookkeepingCategories.get(entry.categoryId)?.name ?? '',
          amountMinor: (existing?.amountMinor ?? 0) + signed(entry),
        });
      }
      return [...groups.values()].sort(
        (left, right) =>
          left.month.localeCompare(right.month) ||
          left.kind.localeCompare(right.kind) ||
          left.categoryName.localeCompare(right.categoryName),
      );
    },
    unbilledReimbursable: async ({ from, to }) =>
      [...state.bookkeepingEntries.values()]
        .filter(
          (entry) =>
            entry.status === 'posted' &&
            entry.kind === 'expense' &&
            entry.reimbursable &&
            entry.reversesEntryId === null &&
            entry.clientId !== null &&
            reversalOf(entry.id) === undefined &&
            entry.entryDate >= from &&
            entry.entryDate <= to,
        )
        .sort(
          (left, right) =>
            left.entryDate.localeCompare(right.entryDate) || left.id.localeCompare(right.id),
        )
        .map((entry) => {
          const hydrated = hydrate(entry);
          return {
            entryId: entry.id,
            entryDate: entry.entryDate,
            counterparty: entry.counterparty,
            categoryName: hydrated.categoryName,
            amountMinor: entry.amountMinor,
            clientId: entry.clientId ?? '',
            clientCode: hydrated.clientCode ?? '',
            clientDisplayName: hydrated.clientDisplayName ?? '',
            caseId: entry.caseId,
            caseCode: hydrated.caseCode,
          };
        }),
  };
}

export function createInMemoryBookkeepingReceiptRepository(
  state: InMemoryBookkeepingState,
): BookkeepingReceiptRepository {
  return {
    create: async (record) => {
      state.bookkeepingReceipts.push({ ...record });
    },
    findById: async (id) => {
      const found = state.bookkeepingReceipts.find((receipt) => receipt.id === id);
      return found === undefined ? null : { ...found };
    },
    listForEntry: async (entryId) =>
      state.bookkeepingReceipts
        .filter((receipt) => receipt.entryId === entryId)
        .map((receipt) => ({ ...receipt })),
  };
}

export function createInMemoryBookkeepingSettingsRepository(
  state: InMemoryBookkeepingState,
): BookkeepingSettingsRepository {
  return {
    get: async () => ({ ...state.bookkeepingSettings }),
    lock: async () => ({ ...state.bookkeepingSettings }),
    update: async (input) => {
      if (state.bookkeepingSettings.version !== input.expectedVersion) {
        return null;
      }
      state.bookkeepingSettings = {
        fiscalYearStartMonth: input.fiscalYearStartMonth,
        lockedThrough: input.lockedThrough,
        updatedAt: input.at,
        version: input.expectedVersion + 1,
      };
      return { ...state.bookkeepingSettings };
    },
  };
}
