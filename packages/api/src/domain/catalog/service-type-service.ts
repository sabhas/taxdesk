import {
  AUDIT_ACTIONS,
  newUuidV7,
  type ServiceType,
  type ServiceTypeCreateRequest,
  type ServiceTypeListQuery,
  type ServiceTypeUpdateRequest,
} from '@taxdesk/shared';
import {
  DuplicateNameError,
  type Repositories,
  type UnitOfWork,
} from '../../repositories/ports.js';
import { appendAuditEvent } from '../auth/audit-service.js';
import { AuthError } from '../auth/errors.js';
import type { Actor } from '../auth/types.js';
import type { ServiceTypeChanges, ServiceTypeRecord } from './types.js';

export interface CatalogServiceDependencies {
  readonly repositories: Repositories;
  readonly unitOfWork: UnitOfWork;
  readonly clock: () => Date;
}

const ENTITY_TYPE = 'service_type';

const FIELDS = [
  'name',
  'description',
  'defaultFeeMinor',
  'defaultDeadlineOffsetDays',
  'duplicateCasePolicy',
  'categoryId',
  'workflowTemplateId',
] as const satisfies readonly (keyof ServiceTypeChanges)[];

export function serviceTypeNotFound(): AuthError {
  return new AuthError(404, 'SERVICE_TYPE_NOT_FOUND', 'The requested service was not found.');
}

function stale(): AuthError {
  return new AuthError(
    412,
    'PRECONDITION_FAILED',
    'This service changed since you loaded it. Refresh, review the latest values, and save again.',
  );
}

function nameExists(): AuthError {
  return new AuthError(
    409,
    'SERVICE_TYPE_NAME_EXISTS',
    'An active service already uses this name.',
    {
      errors: [{ field: 'name', message: 'An active service already uses this name.' }],
    },
  );
}

async function mapDuplicateName<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof DuplicateNameError) {
      throw nameExists();
    }
    throw error;
  }
}

function fieldError(field: string, message: string): AuthError {
  return new AuthError(400, 'VALIDATION_FAILED', message, { errors: [{ field, message }] });
}

function categoryArchived(): AuthError {
  return new AuthError(409, 'SERVICE_CATEGORY_ARCHIVED', 'Choose an active category.', {
    errors: [{ field: 'categoryId', message: 'This category is archived. Choose an active one.' }],
  });
}

/**
 * Inside the write's transaction, share-locks the category and confirms it is
 * still active, so a concurrent category archive cannot strand the service.
 */
async function lockActiveCategory(
  repositories: Repositories,
  categoryId: string,
  onArchived: () => AuthError = categoryArchived,
): Promise<void> {
  const category = await repositories.serviceCategories.lockById(categoryId);
  if (category === null) {
    throw fieldError('categoryId', 'Choose an existing category.');
  }
  if (category.deletedAt !== null) {
    throw onArchived();
  }
}

/**
 * The deployment-wide service catalog (TD-301, TD-311). Services are archived,
 * never deleted; a case keeps the name and fee it copied when it was opened.
 * Every service sits in one active category and owns one workflow template
 * with a published version; new cases follow that template's latest
 * published version.
 */
export class ServiceTypeService {
  constructor(private readonly dependencies: CatalogServiceDependencies) {}

  private get repositories(): Repositories {
    return this.dependencies.repositories;
  }

  private async toDto(record: ServiceTypeRecord): Promise<ServiceType> {
    const [category, template, published] = await Promise.all([
      this.repositories.serviceCategories.findById(record.categoryId),
      this.repositories.workflowTemplates.findTemplate(record.workflowTemplateId),
      this.repositories.workflowTemplates.findLatestPublishedVersion(record.workflowTemplateId),
    ]);
    if (category === null || template === null || published === null) {
      // The schema guarantees all three (foreign keys and the link trigger).
      throw new Error(`Service ${record.id} has a missing category or workflow.`);
    }
    return {
      id: record.id,
      name: record.name,
      description: record.description,
      defaultFeeMinor: record.defaultFeeMinor,
      defaultDeadlineOffsetDays: record.defaultDeadlineOffsetDays,
      duplicateCasePolicy: record.duplicateCasePolicy,
      category: { id: category.id, name: category.name, sortOrder: category.sortOrder },
      workflowTemplate: {
        id: template.id,
        name: template.name,
        publishedVersionNumber: published.versionNumber,
      },
      state: record.deletedAt === null ? 'active' : 'archived',
      archivedAt: record.deletedAt,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      version: record.version,
    };
  }

  /** A template can be linked only once it has a published version to follow. */
  private async assertTemplate(templateId: string): Promise<void> {
    if ((await this.repositories.workflowTemplates.findTemplate(templateId)) === null) {
      throw fieldError('workflowTemplateId', 'Choose an existing workflow.');
    }
    if (
      (await this.repositories.workflowTemplates.findLatestPublishedVersion(templateId)) === null
    ) {
      throw new AuthError(
        409,
        'WORKFLOW_VERSION_NOT_PUBLISHED',
        'Publish a version of this workflow before using it for a service.',
        {
          errors: [
            {
              field: 'workflowTemplateId',
              message: 'This workflow has no published version yet. Publish it first.',
            },
          ],
        },
      );
    }
  }

  async list(query: ServiceTypeListQuery): Promise<ServiceType[]> {
    const records = await this.repositories.serviceTypes.list(query.state);
    return await Promise.all(records.map((record) => this.toDto(record)));
  }

  async get(id: string): Promise<ServiceType> {
    const record = await this.repositories.serviceTypes.findById(id);
    if (record === null) {
      throw serviceTypeNotFound();
    }
    return await this.toDto(record);
  }

  async create(input: {
    readonly actor: Actor;
    readonly request: ServiceTypeCreateRequest;
    readonly requestId: string;
  }): Promise<ServiceType> {
    const now = this.dependencies.clock();
    await this.assertTemplate(input.request.workflowTemplateId);
    const record: ServiceTypeRecord = {
      id: newUuidV7(now.getTime()),
      name: input.request.name,
      description: input.request.description,
      defaultFeeMinor: input.request.defaultFeeMinor,
      defaultDeadlineOffsetDays: input.request.defaultDeadlineOffsetDays,
      duplicateCasePolicy: input.request.duplicateCasePolicy,
      categoryId: input.request.categoryId,
      workflowTemplateId: input.request.workflowTemplateId,
      createdBy: input.actor.userId,
      deletedAt: null,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      version: 1,
    };
    await mapDuplicateName(
      this.dependencies.unitOfWork.run(async (repositories) => {
        await lockActiveCategory(repositories, record.categoryId);
        await repositories.serviceTypes.create(record);
        await appendAuditEvent(repositories.audit, now, {
          actorUserId: input.actor.userId,
          action: AUDIT_ACTIONS.serviceTypeCreated,
          entityType: ENTITY_TYPE,
          entityId: record.id,
          requestId: input.requestId,
          metadata: {
            name: record.name,
            defaultFeeMinor: record.defaultFeeMinor,
            categoryId: record.categoryId,
            workflowTemplateId: record.workflowTemplateId,
          },
        });
      }),
    );
    return await this.toDto(record);
  }

  async update(input: {
    readonly actor: Actor;
    readonly id: string;
    readonly request: ServiceTypeUpdateRequest;
    readonly expectedVersion: number;
    readonly requestId: string;
  }): Promise<ServiceType> {
    const now = this.dependencies.clock();
    const current = await this.repositories.serviceTypes.findById(input.id);
    if (current === null) {
      throw serviceTypeNotFound();
    }
    if (current.version !== input.expectedVersion) {
      throw stale();
    }
    if (current.deletedAt !== null) {
      throw new AuthError(409, 'SERVICE_TYPE_ARCHIVED', 'Restore this service before editing it.');
    }
    if (input.request.workflowTemplateId !== current.workflowTemplateId) {
      await this.assertTemplate(input.request.workflowTemplateId);
    }
    const changes: ServiceTypeChanges = { ...input.request };
    const changed = FIELDS.filter((field) => changes[field] !== current[field]);
    if (changed.length === 0) {
      return await this.toDto(current);
    }
    const updated = await mapDuplicateName(
      this.dependencies.unitOfWork.run(async (repositories) => {
        if (changes.categoryId !== current.categoryId) {
          await lockActiveCategory(repositories, changes.categoryId);
        }
        const next = await repositories.serviceTypes.update({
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
          action: AUDIT_ACTIONS.serviceTypeUpdated,
          entityType: ENTITY_TYPE,
          entityId: current.id,
          requestId: input.requestId,
          metadata: {
            name: next.name,
            changedFields: changed.join(','),
            ...(changed.includes('categoryId')
              ? { previousCategoryId: current.categoryId, categoryId: next.categoryId }
              : {}),
            ...(changed.includes('workflowTemplateId')
              ? {
                  previousWorkflowTemplateId: current.workflowTemplateId,
                  workflowTemplateId: next.workflowTemplateId,
                }
              : {}),
          },
        });
        return next;
      }),
    );
    return await this.toDto(updated);
  }

  async setArchived(input: {
    readonly actor: Actor;
    readonly id: string;
    readonly archived: boolean;
    readonly expectedVersion: number;
    readonly requestId: string;
  }): Promise<ServiceType> {
    const now = this.dependencies.clock();
    const current = await this.repositories.serviceTypes.findById(input.id);
    if (current === null) {
      throw serviceTypeNotFound();
    }
    if (current.version !== input.expectedVersion) {
      throw stale();
    }
    if (input.archived && current.deletedAt !== null) {
      throw new AuthError(409, 'SERVICE_TYPE_ARCHIVED', 'This service is already archived.');
    }
    if (!input.archived && current.deletedAt === null) {
      throw new AuthError(409, 'SERVICE_TYPE_NOT_ARCHIVED', 'This service is not archived.');
    }
    const updated = await mapDuplicateName(
      this.dependencies.unitOfWork.run(async (repositories) => {
        if (!input.archived) {
          await lockActiveCategory(
            repositories,
            current.categoryId,
            () =>
              new AuthError(
                409,
                'SERVICE_CATEGORY_ARCHIVED',
                'This service’s category is archived. Restore the category first.',
              ),
          );
        }
        const next = await repositories.serviceTypes.setArchived({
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
            ? AUDIT_ACTIONS.serviceTypeArchived
            : AUDIT_ACTIONS.serviceTypeRestored,
          entityType: ENTITY_TYPE,
          entityId: current.id,
          requestId: input.requestId,
          metadata: { name: current.name },
        });
        return next;
      }),
    );
    return await this.toDto(updated);
  }
}
