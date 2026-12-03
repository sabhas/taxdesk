import {
  AUDIT_ACTIONS,
  newUuidV7,
  type ServiceCategory,
  type ServiceCategoryCreateRequest,
  type ServiceCategoryListQuery,
  type ServiceCategoryUpdateRequest,
} from '@taxdesk/shared';
import {
  CategoryInUseError,
  DuplicateNameError,
  type Repositories,
} from '../../repositories/ports.js';
import { appendAuditEvent } from '../auth/audit-service.js';
import { AuthError } from '../auth/errors.js';
import type { Actor } from '../auth/types.js';
import type { CatalogServiceDependencies } from './service-type-service.js';
import type { ServiceCategoryChanges, ServiceCategoryRecord } from './types.js';

const ENTITY_TYPE = 'service_category';

const FIELDS = [
  'name',
  'description',
  'sortOrder',
] as const satisfies readonly (keyof ServiceCategoryChanges)[];

export function serviceCategoryNotFound(): AuthError {
  return new AuthError(404, 'SERVICE_CATEGORY_NOT_FOUND', 'The requested category was not found.');
}

function stale(): AuthError {
  return new AuthError(
    412,
    'PRECONDITION_FAILED',
    'This category changed since you loaded it. Refresh, review the latest values, and save again.',
  );
}

function inUse(count: number): AuthError {
  const services = count === 1 ? '1 active service' : `${String(count)} active services`;
  return new AuthError(
    409,
    'SERVICE_CATEGORY_IN_USE',
    `This category has ${services}. Move them to another category or archive them first.`,
  );
}

async function mapStorageErrors<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof DuplicateNameError) {
      throw new AuthError(
        409,
        'SERVICE_CATEGORY_NAME_EXISTS',
        'An active category already uses this name.',
        { errors: [{ field: 'name', message: 'An active category already uses this name.' }] },
      );
    }
    if (error instanceof CategoryInUseError) {
      throw inUse(error.activeServices);
    }
    throw error;
  }
}

/**
 * Service categories (TD-311). Every service sits in one active category.
 * Categories are archived, never deleted, and only once no active service
 * uses them.
 */
export class ServiceCategoryService {
  constructor(private readonly dependencies: CatalogServiceDependencies) {}

  private get repositories(): Repositories {
    return this.dependencies.repositories;
  }

  private toDto(record: ServiceCategoryRecord, activeServiceCount: number): ServiceCategory {
    return {
      id: record.id,
      name: record.name,
      description: record.description,
      sortOrder: record.sortOrder,
      activeServiceCount,
      state: record.deletedAt === null ? 'active' : 'archived',
      archivedAt: record.deletedAt,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      version: record.version,
    };
  }

  private async withCount(record: ServiceCategoryRecord): Promise<ServiceCategory> {
    const counts = await this.repositories.serviceCategories.activeServiceCounts();
    return this.toDto(record, counts.get(record.id) ?? 0);
  }

  async list(query: ServiceCategoryListQuery): Promise<ServiceCategory[]> {
    const [records, counts] = await Promise.all([
      this.repositories.serviceCategories.list(query.state),
      this.repositories.serviceCategories.activeServiceCounts(),
    ]);
    return records.map((record) => this.toDto(record, counts.get(record.id) ?? 0));
  }

  async get(id: string): Promise<ServiceCategory> {
    const record = await this.repositories.serviceCategories.findById(id);
    if (record === null) {
      throw serviceCategoryNotFound();
    }
    return await this.withCount(record);
  }

  async create(input: {
    readonly actor: Actor;
    readonly request: ServiceCategoryCreateRequest;
    readonly requestId: string;
  }): Promise<ServiceCategory> {
    const now = this.dependencies.clock();
    const record: ServiceCategoryRecord = {
      id: newUuidV7(now.getTime()),
      name: input.request.name,
      description: input.request.description,
      sortOrder: input.request.sortOrder,
      createdBy: input.actor.userId,
      deletedAt: null,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      version: 1,
    };
    await mapStorageErrors(
      this.dependencies.unitOfWork.run(async (repositories) => {
        await repositories.serviceCategories.create(record);
        await appendAuditEvent(repositories.audit, now, {
          actorUserId: input.actor.userId,
          action: AUDIT_ACTIONS.serviceCategoryCreated,
          entityType: ENTITY_TYPE,
          entityId: record.id,
          requestId: input.requestId,
          metadata: { name: record.name, sortOrder: record.sortOrder },
        });
      }),
    );
    return this.toDto(record, 0);
  }

  async update(input: {
    readonly actor: Actor;
    readonly id: string;
    readonly request: ServiceCategoryUpdateRequest;
    readonly expectedVersion: number;
    readonly requestId: string;
  }): Promise<ServiceCategory> {
    const now = this.dependencies.clock();
    const current = await this.repositories.serviceCategories.findById(input.id);
    if (current === null) {
      throw serviceCategoryNotFound();
    }
    if (current.version !== input.expectedVersion) {
      throw stale();
    }
    if (current.deletedAt !== null) {
      throw new AuthError(
        409,
        'SERVICE_CATEGORY_ARCHIVED',
        'Restore this category before editing it.',
      );
    }
    const changes: ServiceCategoryChanges = { ...input.request };
    const changed = FIELDS.filter((field) => changes[field] !== current[field]);
    if (changed.length === 0) {
      return await this.withCount(current);
    }
    const updated = await mapStorageErrors(
      this.dependencies.unitOfWork.run(async (repositories) => {
        const next = await repositories.serviceCategories.update({
          id: current.id,
          changes,
          expectedVersion: input.expectedVersion,
          at: now.toISOString(),
        });
        if (next === null) {
          throw stale();
        }
        await appendAuditEvent(repositories.audit, now, {
          actorUserId: input.actor.userId,
          action: AUDIT_ACTIONS.serviceCategoryUpdated,
          entityType: ENTITY_TYPE,
          entityId: current.id,
          requestId: input.requestId,
          metadata: { name: next.name, changedFields: changed.join(',') },
        });
        return next;
      }),
    );
    return await this.withCount(updated);
  }

  async setArchived(input: {
    readonly actor: Actor;
    readonly id: string;
    readonly archived: boolean;
    readonly expectedVersion: number;
    readonly requestId: string;
  }): Promise<ServiceCategory> {
    const now = this.dependencies.clock();
    const current = await this.repositories.serviceCategories.findById(input.id);
    if (current === null) {
      throw serviceCategoryNotFound();
    }
    if (current.version !== input.expectedVersion) {
      throw stale();
    }
    if (input.archived && current.deletedAt !== null) {
      throw new AuthError(409, 'SERVICE_CATEGORY_ARCHIVED', 'This category is already archived.');
    }
    if (!input.archived && current.deletedAt === null) {
      throw new AuthError(409, 'SERVICE_CATEGORY_NOT_ARCHIVED', 'This category is not archived.');
    }
    const updated = await mapStorageErrors(
      this.dependencies.unitOfWork.run(async (repositories) => {
        const next = await repositories.serviceCategories.setArchived({
          id: current.id,
          archivedAt: input.archived ? now.toISOString() : null,
          expectedVersion: input.expectedVersion,
          at: now.toISOString(),
        });
        if (next === null) {
          throw stale();
        }
        await appendAuditEvent(repositories.audit, now, {
          actorUserId: input.actor.userId,
          action: input.archived
            ? AUDIT_ACTIONS.serviceCategoryArchived
            : AUDIT_ACTIONS.serviceCategoryRestored,
          entityType: ENTITY_TYPE,
          entityId: current.id,
          requestId: input.requestId,
          metadata: { name: current.name },
        });
        return next;
      }),
    );
    return await this.withCount(updated);
  }
}
