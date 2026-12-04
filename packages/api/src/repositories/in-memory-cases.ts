/* eslint-disable @typescript-eslint/require-await -- in-memory fakes implement async repository ports synchronously */
import type { ClientRecord } from '../domain/clients/types.js';
import type {
  ServiceCategoryRecord,
  ServiceTypeRecord,
  WorkflowTemplateRecord,
  WorkflowVersionRecord,
} from '../domain/catalog/types.js';
import {
  compareCaseOrder,
  matchesCaseFilter,
  type CaseChecklistItemRecord,
  type CaseStatusHistoryRecord,
  type TaxCaseRecord,
} from '../domain/cases/types.js';
import {
  CategoryInUseError,
  DraftExistsError,
  DuplicateAutomaticCaseError,
  DuplicateNameError,
  type CaseRepository,
  type ServiceCategoryRepository,
  type ServiceTypeRepository,
  type WorkflowTemplateRepository,
} from './ports.js';

export interface InMemoryCaseState {
  serviceCategories: Map<string, ServiceCategoryRecord>;
  serviceTypes: Map<string, ServiceTypeRecord>;
  workflowTemplates: Map<string, WorkflowTemplateRecord>;
  workflowVersions: Map<string, WorkflowVersionRecord>;
  cases: Map<string, TaxCaseRecord>;
  caseStatusHistory: CaseStatusHistoryRecord[];
  caseChecklistItems: Map<string, CaseChecklistItemRecord>;
  caseSequence: number;
}

/** The categories migration 0014 seeds, with the same IDs and order. */
export const SEEDED_SERVICE_CATEGORIES: readonly {
  readonly id: string;
  readonly name: string;
  readonly sortOrder: number;
}[] = [
  { id: '019ab3f0-0000-7000-8000-000000000001', name: 'Income Tax', sortOrder: 10 },
  { id: '019ab3f0-0000-7000-8000-000000000002', name: 'Sales Tax', sortOrder: 20 },
  { id: '019ab3f0-0000-7000-8000-000000000003', name: 'Sales Tax on Services', sortOrder: 30 },
  { id: '019ab3f0-0000-7000-8000-000000000004', name: 'Agri. Income Tax', sortOrder: 40 },
];

/** The seeded "Income Tax" category, for tests that need any active category. */
export const INCOME_TAX_CATEGORY_ID = '019ab3f0-0000-7000-8000-000000000001';

const SEEDED_AT = '2026-11-24T00:00:00.000Z';

export function createInMemoryCaseState(): InMemoryCaseState {
  return {
    serviceCategories: new Map(
      SEEDED_SERVICE_CATEGORIES.map((category) => [
        category.id,
        {
          ...category,
          description: '',
          createdBy: null,
          deletedAt: null,
          createdAt: SEEDED_AT,
          updatedAt: SEEDED_AT,
          version: 1,
        },
      ]),
    ),
    serviceTypes: new Map(),
    workflowTemplates: new Map(),
    workflowVersions: new Map(),
    cases: new Map(),
    caseStatusHistory: [],
    caseChecklistItems: new Map(),
    caseSequence: 0,
  };
}

const byName = (left: { name: string }, right: { name: string }) =>
  left.name.toLowerCase().localeCompare(right.name.toLowerCase());

export function createInMemoryServiceTypeRepository(
  state: InMemoryCaseState,
): ServiceTypeRepository {
  const assertUniqueName = (candidate: ServiceTypeRecord): void => {
    if (candidate.deletedAt !== null) {
      return;
    }
    for (const existing of state.serviceTypes.values()) {
      if (
        existing.id !== candidate.id &&
        existing.deletedAt === null &&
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
    patch: Partial<ServiceTypeRecord>,
  ): ServiceTypeRecord | null => {
    const current = state.serviceTypes.get(id);
    if (current?.version !== expectedVersion) {
      return null;
    }
    const next: ServiceTypeRecord = {
      ...current,
      ...patch,
      updatedAt: at,
      version: current.version + 1,
    };
    assertUniqueName(next);
    state.serviceTypes.set(id, next);
    return { ...next };
  };
  return {
    create: async (record) => {
      assertUniqueName(record);
      state.serviceTypes.set(record.id, { ...record });
    },
    findById: async (id) => {
      const record = state.serviceTypes.get(id);
      return record === undefined ? null : { ...record };
    },
    list: async (filter) =>
      [...state.serviceTypes.values()]
        .filter(
          (record) => filter === 'all' || (filter === 'active') === (record.deletedAt === null),
        )
        .sort(byName)
        .map((record) => ({ ...record })),
    update: async (input) => write(input.id, input.expectedVersion, input.at, input.changes),
    setArchived: async (input) =>
      write(input.id, input.expectedVersion, input.at, { deletedAt: input.archivedAt }),
  };
}

const bySortOrder = (left: ServiceCategoryRecord, right: ServiceCategoryRecord) =>
  left.sortOrder === right.sortOrder ? byName(left, right) : left.sortOrder - right.sortOrder;

export function createInMemoryServiceCategoryRepository(
  state: InMemoryCaseState,
): ServiceCategoryRepository {
  const activeServices = (categoryId: string): number =>
    [...state.serviceTypes.values()].filter(
      (service) => service.categoryId === categoryId && service.deletedAt === null,
    ).length;
  const assertUniqueName = (candidate: ServiceCategoryRecord): void => {
    if (candidate.deletedAt !== null) {
      return;
    }
    for (const existing of state.serviceCategories.values()) {
      if (
        existing.id !== candidate.id &&
        existing.deletedAt === null &&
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
    patch: Partial<ServiceCategoryRecord>,
  ): ServiceCategoryRecord | null => {
    const current = state.serviceCategories.get(id);
    if (current?.version !== expectedVersion) {
      return null;
    }
    const next: ServiceCategoryRecord = {
      ...current,
      ...patch,
      updatedAt: at,
      version: current.version + 1,
    };
    assertUniqueName(next);
    state.serviceCategories.set(id, next);
    return { ...next };
  };
  const find = (id: string): ServiceCategoryRecord | null => {
    const record = state.serviceCategories.get(id);
    return record === undefined ? null : { ...record };
  };
  return {
    create: async (record) => {
      assertUniqueName(record);
      state.serviceCategories.set(record.id, { ...record });
    },
    findById: async (id) => find(id),
    lockById: async (id) => find(id),
    list: async (filter) =>
      [...state.serviceCategories.values()]
        .filter(
          (record) => filter === 'all' || (filter === 'active') === (record.deletedAt === null),
        )
        .sort(bySortOrder)
        .map((record) => ({ ...record })),
    activeServiceCounts: async () => {
      const counts = new Map<string, number>();
      for (const service of state.serviceTypes.values()) {
        if (service.deletedAt === null) {
          counts.set(service.categoryId, (counts.get(service.categoryId) ?? 0) + 1);
        }
      }
      return counts;
    },
    update: async (input) => write(input.id, input.expectedVersion, input.at, input.changes),
    setArchived: async (input) => {
      const current = state.serviceCategories.get(input.id);
      if (
        input.archivedAt !== null &&
        current?.deletedAt === null &&
        current.version === input.expectedVersion
      ) {
        const count = activeServices(input.id);
        if (count > 0) {
          throw new CategoryInUseError(count);
        }
      }
      return write(input.id, input.expectedVersion, input.at, { deletedAt: input.archivedAt });
    },
  };
}

export function createInMemoryWorkflowTemplateRepository(
  state: InMemoryCaseState,
): WorkflowTemplateRepository {
  const assertUniqueName = (candidate: WorkflowTemplateRecord): void => {
    for (const existing of state.workflowTemplates.values()) {
      if (
        existing.id !== candidate.id &&
        existing.name.toLowerCase() === candidate.name.toLowerCase()
      ) {
        throw new DuplicateNameError();
      }
    }
  };
  const copyVersion = (record: WorkflowVersionRecord): WorkflowVersionRecord => ({
    ...record,
    definition: structuredClone(record.definition),
  });
  const insertVersion = (record: WorkflowVersionRecord): void => {
    for (const existing of state.workflowVersions.values()) {
      if (existing.templateId !== record.templateId) continue;
      if (existing.state === 'draft' && record.state === 'draft') {
        throw new DraftExistsError();
      }
      if (existing.versionNumber === record.versionNumber) {
        throw new DraftExistsError();
      }
    }
    state.workflowVersions.set(record.id, copyVersion(record));
  };
  const writeDraft = (
    id: string,
    expectedVersion: number,
    at: string,
    patch: Partial<WorkflowVersionRecord>,
  ): WorkflowVersionRecord | null => {
    const current = state.workflowVersions.get(id);
    if (current?.version !== expectedVersion || current.state !== 'draft') {
      return null;
    }
    const next: WorkflowVersionRecord = {
      ...current,
      ...patch,
      updatedAt: at,
      version: current.version + 1,
    };
    state.workflowVersions.set(id, copyVersion(next));
    return copyVersion(next);
  };
  return {
    create: async (template, draft) => {
      assertUniqueName(template);
      state.workflowTemplates.set(template.id, { ...template });
      insertVersion(draft);
    },
    findTemplate: async (id) => {
      const record = state.workflowTemplates.get(id);
      return record === undefined ? null : { ...record };
    },
    listTemplates: async () =>
      [...state.workflowTemplates.values()].sort(byName).map((record) => ({ ...record })),
    updateTemplate: async (input) => {
      const current = state.workflowTemplates.get(input.id);
      if (current?.version !== input.expectedVersion) {
        return null;
      }
      const next: WorkflowTemplateRecord = {
        ...current,
        name: input.name,
        description: input.description,
        updatedAt: input.at,
        version: current.version + 1,
      };
      assertUniqueName(next);
      state.workflowTemplates.set(next.id, next);
      return { ...next };
    },
    listVersions: async (templateIds) =>
      [...state.workflowVersions.values()]
        .filter((record) => templateIds.includes(record.templateId))
        .sort((left, right) =>
          left.templateId === right.templateId
            ? left.versionNumber - right.versionNumber
            : left.templateId < right.templateId
              ? -1
              : 1,
        )
        .map(copyVersion),
    findVersion: async (id) => {
      const record = state.workflowVersions.get(id);
      return record === undefined ? null : copyVersion(record);
    },
    findLatestPublishedVersion: async (templateId) => {
      const latest = [...state.workflowVersions.values()]
        .filter((record) => record.templateId === templateId && record.state === 'published')
        .sort((left, right) => right.versionNumber - left.versionNumber)[0];
      return latest === undefined ? null : copyVersion(latest);
    },
    createVersion: async (record) => {
      insertVersion(record);
    },
    updateDraft: async (input) =>
      writeDraft(input.id, input.expectedVersion, input.at, {
        definition: structuredClone(input.definition),
      }),
    publish: async (input) =>
      writeDraft(input.id, input.expectedVersion, input.at, {
        state: 'published',
        publishedAt: input.at,
        publishedBy: input.publishedBy,
      }),
  };
}

/**
 * Case test double. It mirrors the PostgreSQL rules that matter to the
 * service: case reads join the client's code and display name, history is
 * append-only, and a stale version writes nothing.
 */
export function createInMemoryCaseRepository(
  state: InMemoryCaseState,
  clients: Map<string, ClientRecord>,
): CaseRepository {
  const itemsFor = (caseId: string): CaseChecklistItemRecord[] =>
    [...state.caseChecklistItems.values()].filter((item) => item.caseId === caseId);
  const withClient = (record: TaxCaseRecord): TaxCaseRecord => {
    const client = clients.get(record.clientId);
    return {
      ...record,
      workflowSnapshot: structuredClone(record.workflowSnapshot),
      clientCode: client?.clientCode ?? record.clientCode,
      clientDisplayName: client?.displayName ?? record.clientDisplayName,
    };
  };
  const writeCase = (
    id: string,
    expectedVersion: number,
    at: string,
    patch: Partial<TaxCaseRecord>,
  ): TaxCaseRecord | null => {
    const current = state.cases.get(id);
    if (current?.version !== expectedVersion || current.deletedAt !== null) {
      return null;
    }
    const next: TaxCaseRecord = {
      ...current,
      ...patch,
      updatedAt: at,
      version: current.version + 1,
    };
    state.cases.set(id, next);
    return withClient(next);
  };
  return {
    nextCaseNumber: async () => {
      state.caseSequence += 1;
      return state.caseSequence;
    },
    lockClientForCaseCreation: async () => {
      // Single-threaded test process: nothing to serialize.
    },
    findActiveDuplicates: async (input) =>
      [...state.cases.values()]
        .filter(
          (record) =>
            record.clientId === input.clientId &&
            record.serviceTypeId === input.serviceTypeId &&
            (input.taxPeriod === null
              ? record.taxYear === input.taxYear
              : record.taxPeriod === input.taxPeriod) &&
            record.deletedAt === null &&
            record.currentStatusKind !== 'completed' &&
            record.currentStatusKind !== 'cancelled',
        )
        .sort(compareCaseOrder)
        .map(withClient),
    countOpenForClient: async (clientId) =>
      [...state.cases.values()].filter(
        (record) =>
          record.clientId === clientId &&
          record.deletedAt === null &&
          record.currentStatusKind !== 'completed' &&
          record.currentStatusKind !== 'cancelled',
      ).length,
    findForPeriod: async (input) =>
      [...state.cases.values()]
        .filter(
          (record) =>
            record.clientId === input.clientId &&
            record.serviceTypeId === input.serviceTypeId &&
            record.taxPeriod === input.taxPeriod,
        )
        .map(withClient),
    serviceHasCases: async (serviceTypeId) =>
      [...state.cases.values()].some((record) => record.serviceTypeId === serviceTypeId),
    create: async (record, initialStatus, items) => {
      if (state.cases.has(record.id)) {
        throw new Error('The case already exists.');
      }
      // Mirrors `tax_cases_automatic_period_key`.
      if (
        record.openedAutomatically &&
        [...state.cases.values()].some(
          (existing) =>
            existing.openedAutomatically &&
            existing.clientId === record.clientId &&
            existing.serviceTypeId === record.serviceTypeId &&
            existing.taxPeriod === record.taxPeriod,
        )
      ) {
        throw new DuplicateAutomaticCaseError();
      }
      state.caseStatusHistory.push({ ...initialStatus });
      state.cases.set(record.id, {
        ...record,
        workflowSnapshot: structuredClone(record.workflowSnapshot),
      });
      for (const item of items) {
        state.caseChecklistItems.set(item.id, { ...item });
      }
    },
    findById: async (id) => {
      const record = state.cases.get(id);
      return record === undefined ? null : withClient(record);
    },
    findByCode: async (caseCode) => {
      const record = [...state.cases.values()].find((taxCase) => taxCase.caseCode === caseCode);
      return record === undefined ? null : withClient(record);
    },
    lockById: async (id) => {
      const record = state.cases.get(id);
      return record === undefined ? null : withClient(record);
    },
    updateDetails: async (input) =>
      writeCase(input.id, input.expectedVersion, input.at, input.changes),
    transition: async (input) => {
      const entry = input.entry;
      const current = state.cases.get(entry.caseId);
      if (current?.version !== input.expectedVersion || current.deletedAt !== null) {
        return null;
      }
      if (current.currentStatusKey !== entry.fromStatusKey) {
        throw new Error('A tax case status changes only through a recorded transition');
      }
      state.caseStatusHistory.push({ ...entry });
      return writeCase(entry.caseId, input.expectedVersion, input.at, {
        currentStatusKey: entry.toStatusKey,
        currentStatusName: entry.toStatusName,
        currentStatusKind: entry.toStatusKind,
        currentStatusHistoryId: entry.id,
      });
    },
    archive: async (input) => {
      const current = state.cases.get(input.id);
      if (
        current?.currentStatusKind !== 'completed' &&
        current?.currentStatusKind !== 'cancelled'
      ) {
        if (current?.version === input.expectedVersion) {
          throw new Error('Only completed or cancelled cases can be archived.');
        }
      }
      return writeCase(input.id, input.expectedVersion, input.at, { deletedAt: input.at });
    },
    listItems: async (caseIds) =>
      [...state.caseChecklistItems.values()]
        .filter((item) => caseIds.includes(item.caseId))
        .sort((left, right) =>
          left.caseId === right.caseId
            ? left.position - right.position
            : left.caseId < right.caseId
              ? -1
              : 1,
        )
        .map((item) => ({ ...item })),
    updateItem: async (input) => {
      const current = state.caseChecklistItems.get(input.itemId);
      if (current?.caseId !== input.caseId || current.version !== input.expectedVersion) {
        return null;
      }
      if (
        input.changes.reviewedBy !== null &&
        input.changes.reviewedBy === input.changes.completedBy
      ) {
        throw new Error('A reviewer never verifies their own work.');
      }
      const next: CaseChecklistItemRecord = {
        ...current,
        ...input.changes,
        updatedAt: input.at,
        version: current.version + 1,
      };
      state.caseChecklistItems.set(next.id, next);
      return { ...next };
    },
    listStatusHistory: async (caseId) =>
      state.caseStatusHistory
        .filter((entry) => entry.caseId === caseId)
        .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
        .map((entry) => ({ ...entry })),
    list: async (filter) => {
      const after = filter.after;
      const matching = [...state.cases.values()]
        .filter((record) => matchesCaseFilter(record, filter, itemsFor(record.id)))
        .filter(
          (record) =>
            after === null ||
            record.dueDate > after.dueDate ||
            (record.dueDate === after.dueDate && record.id > after.id),
        )
        .sort(compareCaseOrder);
      return {
        cases: matching.slice(0, filter.limit).map(withClient),
        hasMore: matching.length > filter.limit,
      };
    },
    count: async (filter) =>
      [...state.cases.values()].filter((record) =>
        matchesCaseFilter(record, filter, itemsFor(record.id)),
      ).length,
  };
}
