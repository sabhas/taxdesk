import {
  AUDIT_ACTIONS,
  BOOKKEEPING_LIMITS,
  addDaysToDate,
  calendarDateIn,
  monthRangeOf,
  monthsInRange,
  newUuidV7,
  unsafeFileNameReason,
  type AuditMetadataValue,
  type BookkeepingCategory,
  type BookkeepingCategoryCreateRequest,
  type BookkeepingCategoryListQuery,
  type BookkeepingEntry,
  type BookkeepingEntryList,
  type BookkeepingReceipt,
  type BookkeepingReportName,
  type BookkeepingSettings,
  type BookkeepingSettingsUpdateRequest,
  type EntryCreateRequest,
  type EntryDraftRequest,
  type EntryKind,
  type EntryListQuery,
  type EntryReverseRequest,
  type MonthlySummary,
  type ProfitAndLoss,
  type ReceiptContentType,
  type UnbilledReimbursable,
} from '@taxdesk/shared';
import { base64UrlToBytes, bytesToBase64Url } from '../../crypto/encoding.js';
import { sha256Hex } from '../../crypto/token.js';
import type { StorageGateway } from '../../storage/gateway.js';
import {
  isStorageProviderError,
  type ProviderDownload,
  type ProviderItem,
} from '../../storage/provider.js';
import {
  DuplicateNameError,
  DuplicateReversalError,
  type Repositories,
  type UnitOfWork,
} from '../../repositories/ports.js';
import { appendAuditEvent } from '../auth/audit-service.js';
import { hasPermission } from '../auth/authorization.js';
import { AuthError, forbidden } from '../auth/errors.js';
import type { Actor } from '../auth/types.js';
import { canAccessClient } from '../clients/client-access.js';
import { buildCsv, formatMinorAsDecimal } from '../reports/csv.js';
import type {
  CategoryRecord,
  EntryRecord,
  EntryWrite,
  ReceiptRecord,
  SettingsRecord,
} from './types.js';

export interface BookkeepingServiceDependencies {
  readonly repositories: Repositories;
  readonly unitOfWork: UnitOfWork;
  readonly clock: () => Date;
  readonly storage: StorageGateway;
}

const DEFAULT_TIMEZONE = 'Asia/Karachi';
const ENTRY = 'bookkeeping_entry';
const CATEGORY = 'bookkeeping_category';
const SETTINGS = 'bookkeeping_settings';

export interface IdempotentResult<T> {
  readonly value: T;
  readonly replayed: boolean;
}

function validation(field: string, message: string): AuthError {
  return new AuthError(400, 'VALIDATION_FAILED', message, { errors: [{ field, message }] });
}

function stale(what: string): AuthError {
  return new AuthError(
    412,
    'PRECONDITION_FAILED',
    `This ${what} changed since you loaded it. Refresh, review the latest values, and try again.`,
  );
}

function entryNotFound(): AuthError {
  return new AuthError(404, 'BOOKKEEPING_ENTRY_NOT_FOUND', 'The requested entry was not found.');
}

function categoryNotFound(): AuthError {
  return new AuthError(
    404,
    'BOOKKEEPING_CATEGORY_NOT_FOUND',
    'The requested category was not found.',
  );
}

function periodLocked(lockedThrough: string): AuthError {
  return new AuthError(
    409,
    'BOOKKEEPING_PERIOD_LOCKED',
    `The books are locked through ${lockedThrough}. Use a later date, or ask an administrator to change the lock.`,
    { errors: [{ field: 'entryDate', message: `The books are locked through ${lockedThrough}.` }] },
  );
}

function encodeCursor(entryDate: string, id: string): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify([entryDate, id])));
}

function decodeCursor(value: string): { entryDate: string; id: string } {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(base64UrlToBytes(value)));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/u.test(parsed[0]) &&
      typeof parsed[1] === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(parsed[1])
    ) {
      return { entryDate: parsed[0], id: parsed[1] };
    }
  } catch {
    // Fall through to the validation error.
  }
  throw validation('cursor', 'The page cursor is not valid.');
}

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  return signature.every((byte, index) => bytes[index] === byte);
}

/** The receipt's type from its first bytes, never from the name or the browser's claim. */
export function sniffReceiptType(bytes: Uint8Array): ReceiptContentType | null {
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return 'application/pdf';
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return 'image/jpeg';
  }
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'image/png';
  }
  return null;
}

const CATEGORY_NAME_TAKEN = new AuthError(
  409,
  'BOOKKEEPING_CATEGORY_NAME_EXISTS',
  'A category of this kind already uses this name.',
  { errors: [{ field: 'name', message: 'A category of this kind already uses this name.' }] },
);

async function mapNameErrors<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof DuplicateNameError) {
      throw CATEGORY_NAME_TAKEN;
    }
    throw error;
  }
}

/**
 * The firm's own books (Epic 9, ADR 0015): categories, draft and posted entries,
 * linked reversals, receipts through the storage gateway, the period lock, and
 * cash-basis reports. Invoice income is read from payments, never copied.
 */
export class BookkeepingService {
  constructor(private readonly dependencies: BookkeepingServiceDependencies) {}

  private get repositories(): Repositories {
    return this.dependencies.repositories;
  }

  private now(): Date {
    return this.dependencies.clock();
  }

  private requirePermission(
    actor: Actor,
    permission: 'bookkeeping.read' | 'bookkeeping.manage' | 'bookkeeping.reverse',
  ): void {
    if (!hasPermission(actor, permission)) {
      throw forbidden();
    }
  }

  private async timezone(repositories: Repositories = this.repositories): Promise<string> {
    return (await repositories.firm.get())?.timezone ?? DEFAULT_TIMEZONE;
  }

  private async today(repositories: Repositories = this.repositories): Promise<string> {
    return calendarDateIn(await this.timezone(repositories), this.now());
  }

  private async idempotent<T>(
    repositories: Repositories,
    input: {
      readonly actor: Actor;
      readonly scope: string;
      readonly key: string;
      readonly request: unknown;
      readonly resourceId: string | null;
    },
    work: () => Promise<T>,
  ): Promise<IdempotentResult<T>> {
    const claim = await repositories.idempotency.begin({
      actorUserId: input.actor.userId,
      scope: input.scope,
      key: input.key,
      requestHash: await sha256Hex(JSON.stringify(input.request)),
      at: this.now().toISOString(),
    });
    if (claim.kind === 'conflict') {
      throw new AuthError(
        409,
        'IDEMPOTENCY_KEY_REUSED',
        'This idempotency key was already used for a different request. Start the action again.',
      );
    }
    if (claim.kind === 'replay') {
      return { value: claim.response as T, replayed: true };
    }
    const value = await work();
    await repositories.idempotency.complete({
      actorUserId: input.actor.userId,
      scope: input.scope,
      key: input.key,
      resourceId: input.resourceId,
      response: value,
    });
    return { value, replayed: false };
  }

  // -------------------------------------------------------------------------
  // Mapping
  // -------------------------------------------------------------------------

  private categoryDto(record: CategoryRecord): BookkeepingCategory {
    return {
      id: record.id,
      kind: record.kind,
      name: record.name,
      state: record.archivedAt === null ? 'active' : 'archived',
      archivedAt: record.archivedAt,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      version: record.version,
    };
  }

  private entryDto(record: EntryRecord): BookkeepingEntry {
    return {
      id: record.id,
      kind: record.kind,
      status: record.status,
      entryDate: record.entryDate,
      categoryId: record.categoryId,
      categoryName: record.categoryName,
      counterparty: record.counterparty,
      method: record.method,
      amountMinor: record.amountMinor,
      description: record.description,
      clientId: record.clientId,
      clientCode: record.clientCode,
      clientDisplayName: record.clientDisplayName,
      caseId: record.caseId,
      caseCode: record.caseCode,
      reimbursable: record.reimbursable,
      reversesEntryId: record.reversesEntryId,
      reversalReason: record.reversalReason,
      reversedByEntryId: record.reversedByEntryId,
      receiptCount: record.receiptCount,
      createdBy: record.createdBy,
      postedAt: record.postedAt,
      postedBy: record.postedBy,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      version: record.version,
    };
  }

  private receiptDto(record: ReceiptRecord): BookkeepingReceipt {
    return {
      id: record.id,
      entryId: record.entryId,
      fileName: record.fileName,
      contentType: record.contentType,
      sizeBytes: record.sizeBytes,
      uploadedAt: record.createdAt,
    };
  }

  private settingsDto(record: SettingsRecord): BookkeepingSettings {
    return {
      fiscalYearStartMonth: record.fiscalYearStartMonth,
      lockedThrough: record.lockedThrough,
      updatedAt: record.updatedAt,
      version: record.version,
    };
  }

  private entryAudit(record: EntryRecord): Record<string, AuditMetadataValue> {
    return {
      kind: record.kind,
      categoryId: record.categoryId,
      amountMinor: record.amountMinor,
      entryDate: record.entryDate,
    };
  }

  // -------------------------------------------------------------------------
  // Categories (TD-902)
  // -------------------------------------------------------------------------

  async listCategories(
    actor: Actor,
    query: BookkeepingCategoryListQuery,
  ): Promise<BookkeepingCategory[]> {
    this.requirePermission(actor, 'bookkeeping.read');
    const records = await this.repositories.bookkeepingCategories.list({
      kind: query.kind ?? null,
      state: query.state,
    });
    return records.map((record) => this.categoryDto(record));
  }

  async createCategory(input: {
    readonly actor: Actor;
    readonly request: BookkeepingCategoryCreateRequest;
    readonly requestId: string;
  }): Promise<BookkeepingCategory> {
    this.requirePermission(input.actor, 'bookkeeping.manage');
    const now = this.now();
    const record: CategoryRecord = {
      id: newUuidV7(now.getTime()),
      kind: input.request.kind,
      name: input.request.name,
      archivedAt: null,
      createdBy: input.actor.userId,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      version: 1,
    };
    await mapNameErrors(
      this.dependencies.unitOfWork.run(async (repositories) => {
        await repositories.bookkeepingCategories.create(record);
        await appendAuditEvent(repositories.audit, now, {
          actorUserId: input.actor.userId,
          action: AUDIT_ACTIONS.bookkeepingCategoryCreated,
          entityType: CATEGORY,
          entityId: record.id,
          requestId: input.requestId,
          metadata: { categoryId: record.id, name: record.name, kind: record.kind },
        });
      }),
    );
    return this.categoryDto(record);
  }

  async renameCategory(input: {
    readonly actor: Actor;
    readonly id: string;
    readonly name: string;
    readonly expectedVersion: number;
    readonly requestId: string;
  }): Promise<BookkeepingCategory> {
    this.requirePermission(input.actor, 'bookkeeping.manage');
    const now = this.now();
    const current = await this.repositories.bookkeepingCategories.findById(input.id);
    if (current === null) {
      throw categoryNotFound();
    }
    if (current.version !== input.expectedVersion) {
      throw stale('category');
    }
    if (current.archivedAt !== null) {
      throw new AuthError(
        409,
        'BOOKKEEPING_CATEGORY_ARCHIVED',
        'Restore this category before renaming it.',
      );
    }
    if (current.name === input.name) {
      return this.categoryDto(current);
    }
    const updated = await mapNameErrors(
      this.dependencies.unitOfWork.run(async (repositories) => {
        const next = await repositories.bookkeepingCategories.rename({
          id: current.id,
          name: input.name,
          expectedVersion: input.expectedVersion,
          at: now.toISOString(),
        });
        if (next === null) {
          throw stale('category');
        }
        await appendAuditEvent(repositories.audit, now, {
          actorUserId: input.actor.userId,
          action: AUDIT_ACTIONS.bookkeepingCategoryRenamed,
          entityType: CATEGORY,
          entityId: current.id,
          requestId: input.requestId,
          metadata: { categoryId: current.id, name: next.name, previousName: current.name },
        });
        return next;
      }),
    );
    return this.categoryDto(updated);
  }

  async setCategoryArchived(input: {
    readonly actor: Actor;
    readonly id: string;
    readonly archived: boolean;
    readonly expectedVersion: number;
    readonly requestId: string;
  }): Promise<BookkeepingCategory> {
    this.requirePermission(input.actor, 'bookkeeping.manage');
    const now = this.now();
    const current = await this.repositories.bookkeepingCategories.findById(input.id);
    if (current === null) {
      throw categoryNotFound();
    }
    if (current.version !== input.expectedVersion) {
      throw stale('category');
    }
    if (input.archived && current.archivedAt !== null) {
      throw new AuthError(
        409,
        'BOOKKEEPING_CATEGORY_ARCHIVED',
        'This category is already archived.',
      );
    }
    if (!input.archived && current.archivedAt === null) {
      throw new AuthError(
        409,
        'BOOKKEEPING_CATEGORY_NOT_ARCHIVED',
        'This category is not archived.',
      );
    }
    const updated = await this.dependencies.unitOfWork.run(async (repositories) => {
      const next = await repositories.bookkeepingCategories.setArchived({
        id: current.id,
        archivedAt: input.archived ? now.toISOString() : null,
        expectedVersion: input.expectedVersion,
        at: now.toISOString(),
      });
      if (next === null) {
        throw stale('category');
      }
      await appendAuditEvent(repositories.audit, now, {
        actorUserId: input.actor.userId,
        action: input.archived
          ? AUDIT_ACTIONS.bookkeepingCategoryArchived
          : AUDIT_ACTIONS.bookkeepingCategoryRestored,
        entityType: CATEGORY,
        entityId: current.id,
        requestId: input.requestId,
        metadata: { categoryId: current.id, name: current.name },
      });
      return next;
    });
    return this.categoryDto(updated);
  }

  // -------------------------------------------------------------------------
  // Drafts (TD-903, TD-905)
  // -------------------------------------------------------------------------

  /** Checks the category, the date, and the client and case links of a draft. */
  private async validateDraft(
    repositories: Repositories,
    actor: Actor,
    kind: EntryKind,
    request: EntryDraftRequest,
  ): Promise<void> {
    const category = await repositories.bookkeepingCategories.findById(request.categoryId);
    if (category?.kind !== kind) {
      throw validation('categoryId', 'Choose a category of the right kind.');
    }
    if (category.archivedAt !== null) {
      throw validation('categoryId', 'This category is archived. Choose another.');
    }
    const today = await this.today(repositories);
    if (request.entryDate > addDaysToDate(today, 1)) {
      throw validation('entryDate', 'The date cannot be in the future.');
    }
    if (request.reimbursable && kind !== 'expense') {
      throw validation('reimbursable', 'Only an expense can be reimbursable.');
    }
    if (request.caseId !== null && request.clientId === null) {
      throw validation('clientId', 'Choose the case’s client as well.');
    }
    if (request.clientId !== null) {
      const client = await repositories.clients.findById(request.clientId);
      if (client === null || !canAccessClient(actor, client)) {
        throw validation('clientId', 'Choose an existing client.');
      }
      if (client.deletedAt !== null) {
        throw validation('clientId', 'This client is archived. Restore it or choose another.');
      }
      if (request.caseId !== null) {
        const taxCase = await repositories.cases.findById(request.caseId);
        if (taxCase?.clientId !== client.id) {
          throw validation('caseId', 'Choose a case that belongs to this client.');
        }
      }
    }
  }

  async createDraft(input: {
    readonly actor: Actor;
    readonly request: EntryCreateRequest;
    readonly requestId: string;
  }): Promise<BookkeepingEntry> {
    this.requirePermission(input.actor, 'bookkeeping.manage');
    const { request } = input;
    const now = this.now();
    const at = now.toISOString();
    return await this.dependencies.unitOfWork.run(async (repositories) => {
      await this.validateDraft(repositories, input.actor, request.kind, request);
      const write: EntryWrite = {
        id: newUuidV7(now.getTime()),
        kind: request.kind,
        status: 'draft',
        entryDate: request.entryDate,
        categoryId: request.categoryId,
        counterparty: request.counterparty,
        method: request.method,
        amountMinor: request.amountMinor,
        description: request.description,
        clientId: request.clientId,
        caseId: request.caseId,
        reimbursable: request.reimbursable,
        reversesEntryId: null,
        reversalReason: null,
        createdBy: input.actor.userId,
        postedAt: null,
        postedBy: null,
        createdAt: at,
        updatedAt: at,
        version: 1,
      };
      await repositories.bookkeepingEntries.create(write);
      const created = await repositories.bookkeepingEntries.findById(write.id);
      if (created === null) {
        throw new Error('The entry was not saved.');
      }
      await appendAuditEvent(repositories.audit, now, {
        actorUserId: input.actor.userId,
        action: AUDIT_ACTIONS.bookkeepingEntryDrafted,
        entityType: ENTRY,
        entityId: created.id,
        requestId: input.requestId,
        metadata: { entryId: created.id, ...this.entryAudit(created) },
      });
      return this.entryDto(created);
    });
  }

  async updateDraft(input: {
    readonly actor: Actor;
    readonly id: string;
    readonly request: EntryDraftRequest;
    readonly expectedVersion: number;
    readonly requestId: string;
  }): Promise<BookkeepingEntry> {
    this.requirePermission(input.actor, 'bookkeeping.manage');
    const now = this.now();
    return await this.dependencies.unitOfWork.run(async (repositories) => {
      const current = await repositories.bookkeepingEntries.lockById(input.id);
      if (current === null) {
        throw entryNotFound();
      }
      if (current.status !== 'draft') {
        throw new AuthError(
          409,
          'BOOKKEEPING_ENTRY_NOT_DRAFT',
          'A posted entry cannot be edited. Reverse it and enter a new one.',
        );
      }
      if (current.version !== input.expectedVersion) {
        throw stale('entry');
      }
      await this.validateDraft(repositories, input.actor, current.kind, input.request);
      const next = await repositories.bookkeepingEntries.updateDraft({
        id: current.id,
        changes: input.request,
        expectedVersion: input.expectedVersion,
        at: now.toISOString(),
      });
      if (next === null) {
        throw stale('entry');
      }
      await appendAuditEvent(repositories.audit, now, {
        actorUserId: input.actor.userId,
        action: AUDIT_ACTIONS.bookkeepingEntryDraftUpdated,
        entityType: ENTRY,
        entityId: current.id,
        requestId: input.requestId,
        metadata: { entryId: current.id, ...this.entryAudit(next) },
      });
      return this.entryDto(next);
    });
  }

  async deleteDraft(input: {
    readonly actor: Actor;
    readonly id: string;
    readonly expectedVersion: number;
    readonly requestId: string;
  }): Promise<void> {
    this.requirePermission(input.actor, 'bookkeeping.manage');
    const now = this.now();
    await this.dependencies.unitOfWork.run(async (repositories) => {
      const current = await repositories.bookkeepingEntries.lockById(input.id);
      if (current === null) {
        throw entryNotFound();
      }
      if (current.status !== 'draft') {
        throw new AuthError(
          409,
          'BOOKKEEPING_ENTRY_NOT_DRAFT',
          'A posted entry cannot be deleted. Reverse it instead.',
        );
      }
      if (current.version !== input.expectedVersion) {
        throw stale('entry');
      }
      if ((await repositories.bookkeepingReceipts.listForEntry(current.id)).length > 0) {
        throw new AuthError(
          409,
          'BOOKKEEPING_ENTRY_NOT_DRAFT',
          'This draft has receipts attached, so it cannot be deleted. Post it instead.',
        );
      }
      if (
        !(await repositories.bookkeepingEntries.deleteDraft({
          id: current.id,
          expectedVersion: input.expectedVersion,
        }))
      ) {
        throw stale('entry');
      }
      await appendAuditEvent(repositories.audit, now, {
        actorUserId: input.actor.userId,
        action: AUDIT_ACTIONS.bookkeepingEntryDraftDeleted,
        entityType: ENTRY,
        entityId: current.id,
        requestId: input.requestId,
        metadata: { entryId: current.id, ...this.entryAudit(current) },
      });
    });
  }

  // -------------------------------------------------------------------------
  // Posting and reversal (TD-903, TD-906, TD-907)
  // -------------------------------------------------------------------------

  async postEntry(input: {
    readonly actor: Actor;
    readonly id: string;
    readonly expectedVersion: number;
    readonly idempotencyKey: string;
    readonly requestId: string;
  }): Promise<IdempotentResult<BookkeepingEntry>> {
    this.requirePermission(input.actor, 'bookkeeping.manage');
    return await this.dependencies.unitOfWork.run(
      async (repositories) =>
        await this.idempotent(
          repositories,
          {
            actor: input.actor,
            scope: `bookkeeping.post:${input.id}`,
            key: input.idempotencyKey,
            request: { id: input.id, version: input.expectedVersion },
            resourceId: input.id,
          },
          async () => {
            const settings = await repositories.bookkeepingSettings.lock();
            const current = await repositories.bookkeepingEntries.lockById(input.id);
            if (current === null) {
              throw entryNotFound();
            }
            if (current.status !== 'draft') {
              throw new AuthError(
                409,
                'BOOKKEEPING_ENTRY_NOT_DRAFT',
                'This entry is already posted.',
              );
            }
            if (current.version !== input.expectedVersion) {
              throw stale('entry');
            }
            if (settings.lockedThrough !== null && current.entryDate <= settings.lockedThrough) {
              throw periodLocked(settings.lockedThrough);
            }
            // The category may have been archived after the draft was saved.
            const category = await repositories.bookkeepingCategories.findById(current.categoryId);
            if (category?.archivedAt !== null) {
              throw validation(
                'categoryId',
                'This category is archived. Choose another before posting.',
              );
            }
            const now = this.now();
            const posted = await repositories.bookkeepingEntries.post({
              id: current.id,
              postedBy: input.actor.userId,
              expectedVersion: input.expectedVersion,
              at: now.toISOString(),
            });
            if (posted === null) {
              throw stale('entry');
            }
            await appendAuditEvent(repositories.audit, now, {
              actorUserId: input.actor.userId,
              action: AUDIT_ACTIONS.bookkeepingEntryPosted,
              entityType: ENTRY,
              entityId: posted.id,
              requestId: input.requestId,
              metadata: { entryId: posted.id, ...this.entryAudit(posted) },
            });
            return this.entryDto(posted);
          },
        ),
    );
  }

  async reverseEntry(input: {
    readonly actor: Actor;
    readonly id: string;
    readonly request: EntryReverseRequest;
    readonly idempotencyKey: string;
    readonly requestId: string;
  }): Promise<IdempotentResult<BookkeepingEntry>> {
    this.requirePermission(input.actor, 'bookkeeping.reverse');
    try {
      return await this.dependencies.unitOfWork.run(
        async (repositories) =>
          await this.idempotent(
            repositories,
            {
              actor: input.actor,
              scope: `bookkeeping.reverse:${input.id}`,
              key: input.idempotencyKey,
              request: { id: input.id, reason: input.request.reason },
              resourceId: input.id,
            },
            async () => {
              const settings = await repositories.bookkeepingSettings.lock();
              const original = await repositories.bookkeepingEntries.lockById(input.id);
              if (original === null) {
                throw entryNotFound();
              }
              if (original.status !== 'posted') {
                throw new AuthError(
                  409,
                  'BOOKKEEPING_ENTRY_NOT_POSTED',
                  'Only a posted entry can be reversed. Delete a draft instead.',
                );
              }
              if (original.reversesEntryId !== null) {
                throw new AuthError(
                  409,
                  'BOOKKEEPING_ENTRY_IS_REVERSAL',
                  'A reversal cannot be reversed. Enter a new entry instead.',
                );
              }
              if (original.reversedByEntryId !== null) {
                throw this.alreadyReversed();
              }
              const today = await this.today(repositories);
              // A reversal takes effect on its own posting date, never earlier than the entry.
              const entryDate = today < original.entryDate ? original.entryDate : today;
              if (settings.lockedThrough !== null && entryDate <= settings.lockedThrough) {
                throw periodLocked(settings.lockedThrough);
              }
              const now = this.now();
              const at = now.toISOString();
              const write: EntryWrite = {
                id: newUuidV7(now.getTime()),
                kind: original.kind,
                status: 'posted',
                entryDate,
                categoryId: original.categoryId,
                counterparty: original.counterparty,
                method: original.method,
                amountMinor: original.amountMinor,
                description: original.description,
                clientId: original.clientId,
                caseId: original.caseId,
                reimbursable: original.reimbursable,
                reversesEntryId: original.id,
                reversalReason: input.request.reason,
                createdBy: input.actor.userId,
                postedAt: at,
                postedBy: input.actor.userId,
                createdAt: at,
                updatedAt: at,
                version: 1,
              };
              await repositories.bookkeepingEntries.create(write);
              const reversal = await repositories.bookkeepingEntries.findById(write.id);
              if (reversal === null) {
                throw new Error('The reversal was not saved.');
              }
              await appendAuditEvent(repositories.audit, now, {
                actorUserId: input.actor.userId,
                action: AUDIT_ACTIONS.bookkeepingEntryReversed,
                entityType: ENTRY,
                entityId: original.id,
                requestId: input.requestId,
                metadata: {
                  entryId: original.id,
                  reversalEntryId: reversal.id,
                  ...this.entryAudit(original),
                  reversalDate: reversal.entryDate,
                },
              });
              return this.entryDto(reversal);
            },
          ),
      );
    } catch (error) {
      if (error instanceof DuplicateReversalError) {
        throw this.alreadyReversed();
      }
      throw error;
    }
  }

  private alreadyReversed(): AuthError {
    return new AuthError(
      409,
      'BOOKKEEPING_ALREADY_REVERSED',
      'This entry has already been reversed.',
    );
  }

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------

  async getEntry(actor: Actor, id: string): Promise<BookkeepingEntry> {
    this.requirePermission(actor, 'bookkeeping.read');
    const record = await this.repositories.bookkeepingEntries.findById(id);
    if (record === null) {
      throw entryNotFound();
    }
    return this.entryDto(record);
  }

  async listEntries(actor: Actor, query: EntryListQuery): Promise<BookkeepingEntryList> {
    this.requirePermission(actor, 'bookkeeping.read');
    const page = await this.repositories.bookkeepingEntries.list({
      kind: query.kind ?? null,
      status: query.status ?? null,
      categoryId: query.categoryId ?? null,
      from: query.from ?? null,
      to: query.to ?? null,
      after: query.cursor === undefined ? null : decodeCursor(query.cursor),
      limit: query.limit,
    });
    const last = page.entries.at(-1);
    return {
      entries: page.entries.map((record) => this.entryDto(record)),
      nextCursor: page.hasMore && last !== undefined ? encodeCursor(last.entryDate, last.id) : null,
    };
  }

  async suggestCounterparties(actor: Actor, kind: EntryKind, prefix: string): Promise<string[]> {
    this.requirePermission(actor, 'bookkeeping.read');
    return await this.repositories.bookkeepingEntries.counterpartySuggestions({
      kind,
      prefix,
      limit: 8,
    });
  }

  // -------------------------------------------------------------------------
  // Settings (TD-907)
  // -------------------------------------------------------------------------

  async getSettings(actor: Actor): Promise<BookkeepingSettings> {
    this.requirePermission(actor, 'bookkeeping.read');
    return this.settingsDto(await this.repositories.bookkeepingSettings.get());
  }

  async updateSettings(input: {
    readonly actor: Actor;
    readonly request: BookkeepingSettingsUpdateRequest;
    readonly expectedVersion: number;
    readonly requestId: string;
  }): Promise<BookkeepingSettings> {
    // Only an administrator changes the fiscal year or the lock; the books are
    // read by managers and billing staff, so a plain permission is not enough.
    if (!input.actor.roles.includes('administrator')) {
      throw forbidden();
    }
    const now = this.now();
    return await this.dependencies.unitOfWork.run(async (repositories) => {
      const current = await repositories.bookkeepingSettings.lock();
      if (current.version !== input.expectedVersion) {
        throw stale('setting');
      }
      const { fiscalYearStartMonth, lockedThrough } = input.request;
      if (
        current.fiscalYearStartMonth === fiscalYearStartMonth &&
        current.lockedThrough === lockedThrough
      ) {
        return this.settingsDto(current);
      }
      const next = await repositories.bookkeepingSettings.update({
        fiscalYearStartMonth,
        lockedThrough,
        updatedBy: input.actor.userId,
        expectedVersion: input.expectedVersion,
        at: now.toISOString(),
      });
      if (next === null) {
        throw stale('setting');
      }
      if (current.lockedThrough !== lockedThrough) {
        await appendAuditEvent(repositories.audit, now, {
          actorUserId: input.actor.userId,
          action: AUDIT_ACTIONS.bookkeepingPeriodLocked,
          entityType: SETTINGS,
          entityId: null,
          requestId: input.requestId,
          metadata: { oldLockedThrough: current.lockedThrough, newLockedThrough: lockedThrough },
        });
      }
      if (current.fiscalYearStartMonth !== fiscalYearStartMonth) {
        await appendAuditEvent(repositories.audit, now, {
          actorUserId: input.actor.userId,
          action: AUDIT_ACTIONS.bookkeepingFiscalYearChanged,
          entityType: SETTINGS,
          entityId: null,
          requestId: input.requestId,
          metadata: {
            oldStartMonth: current.fiscalYearStartMonth,
            newStartMonth: fiscalYearStartMonth,
          },
        });
      }
      return this.settingsDto(next);
    });
  }

  // -------------------------------------------------------------------------
  // Receipts (TD-904)
  // -------------------------------------------------------------------------

  async listReceipts(actor: Actor, entryId: string): Promise<BookkeepingReceipt[]> {
    this.requirePermission(actor, 'bookkeeping.read');
    if ((await this.repositories.bookkeepingEntries.findById(entryId)) === null) {
      throw entryNotFound();
    }
    const records = await this.repositories.bookkeepingReceipts.listForEntry(entryId);
    return records.map((record) => this.receiptDto(record));
  }

  async addReceipt(input: {
    readonly actor: Actor;
    readonly entryId: string;
    readonly fileName: string;
    readonly bytes: Uint8Array;
    readonly idempotencyKey: string;
    readonly requestId: string;
  }): Promise<IdempotentResult<BookkeepingReceipt>> {
    this.requirePermission(input.actor, 'bookkeeping.manage');
    const { bytes } = input;
    if (bytes.length === 0) {
      throw validation('file', 'Choose a receipt file.');
    }
    if (bytes.length > BOOKKEEPING_LIMITS.receiptMaxBytes) {
      throw new AuthError(413, 'DOCUMENT_TOO_LARGE', 'The receipt is larger than 4 MB.');
    }
    const fileName = input.fileName.trim();
    if (
      fileName.length > BOOKKEEPING_LIMITS.fileNameMax ||
      unsafeFileNameReason(fileName) !== null
    ) {
      throw validation('file', 'Use a shorter file name without special characters.');
    }
    const contentType = sniffReceiptType(bytes);
    if (contentType === null) {
      throw new AuthError(
        415,
        'DOCUMENT_TYPE_NOT_ALLOWED',
        'Receipts can be PDF, JPEG, or PNG files.',
      );
    }
    const entry = await this.repositories.bookkeepingEntries.findById(input.entryId);
    if (entry === null) {
      throw entryNotFound();
    }
    const hash = await sha256Hex(bytesToBase64Url(bytes.subarray(0, 64)) + String(bytes.length));
    return await this.dependencies.unitOfWork.run(
      async (repositories) =>
        await this.idempotent(
          repositories,
          {
            actor: input.actor,
            scope: `bookkeeping.receipt:${input.entryId}`,
            key: input.idempotencyKey,
            request: { fileName, size: bytes.length, head: hash },
            resourceId: input.entryId,
          },
          async () => {
            const locked = await repositories.bookkeepingEntries.lockById(input.entryId);
            if (locked === null) {
              throw entryNotFound();
            }
            const existing = await repositories.bookkeepingReceipts.listForEntry(locked.id);
            if (existing.length >= BOOKKEEPING_LIMITS.receiptsPerEntryMax) {
              throw new AuthError(
                409,
                'BOOKKEEPING_RECEIPT_LIMIT',
                `An entry can hold at most ${String(BOOKKEEPING_LIMITS.receiptsPerEntryMax)} receipts.`,
              );
            }
            const now = this.now();
            const stored = await this.storeReceipt({
              actor: input.actor,
              entryDate: locked.entryDate,
              fileName,
              bytes,
              requestId: input.requestId,
            });
            const record: ReceiptRecord = {
              id: newUuidV7(now.getTime()),
              entryId: locked.id,
              providerType: stored.providerType,
              externalItemId: stored.item.externalItemId,
              externalDriveId: stored.item.driveId,
              fileName: stored.item.name.slice(0, BOOKKEEPING_LIMITS.fileNameMax),
              contentType,
              sizeBytes: bytes.length,
              uploadedBy: input.actor.userId,
              createdAt: now.toISOString(),
            };
            await repositories.bookkeepingReceipts.create(record);
            await appendAuditEvent(repositories.audit, now, {
              actorUserId: input.actor.userId,
              action: AUDIT_ACTIONS.bookkeepingReceiptAdded,
              entityType: ENTRY,
              entityId: locked.id,
              requestId: input.requestId,
              metadata: { entryId: locked.id, receiptId: record.id, sizeBytes: record.sizeBytes },
            });
            return this.receiptDto(record);
          },
        ),
    );
  }

  private async storeReceipt(input: {
    readonly actor: Actor;
    readonly entryDate: string;
    readonly fileName: string;
    readonly bytes: Uint8Array;
    readonly requestId: string;
  }): Promise<{ item: ProviderItem; providerType: ReceiptRecord['providerType'] }> {
    // bookkeeping/receipts/<YYYY-MM>/<file>: browsable, and free of client data.
    const path = {
      segments: ['bookkeeping', 'receipts', input.entryDate.slice(0, 7)],
      fileName: input.fileName,
    };
    return await this.dependencies.storage.run(
      async (context) => {
        const session = await context.provider.createUploadSession(context.credentials, {
          path,
          sizeBytes: input.bytes.length,
        });
        const result = await context.provider.uploadChunk({
          session,
          offset: 0,
          totalSize: input.bytes.length,
          bytes: input.bytes,
        });
        if (result.kind !== 'complete') {
          await context.provider.cancelUploadSession(session).catch(() => undefined);
          throw new AuthError(
            503,
            'STORAGE_UNAVAILABLE',
            'Document storage did not accept the file. Try again shortly.',
          );
        }
        return { item: result.item, providerType: context.providerType };
      },
      { requestId: input.requestId, actorUserId: input.actor.userId },
    );
  }

  async downloadReceipt(input: {
    readonly actor: Actor;
    readonly entryId: string;
    readonly receiptId: string;
    readonly requestId: string;
  }): Promise<{
    readonly fileName: string;
    readonly contentType: ReceiptContentType;
    readonly download: ProviderDownload;
  }> {
    this.requirePermission(input.actor, 'bookkeeping.read');
    const record = await this.repositories.bookkeepingReceipts.findById(input.receiptId);
    if (record?.entryId !== input.entryId) {
      throw new AuthError(
        404,
        'BOOKKEEPING_RECEIPT_NOT_FOUND',
        'The requested receipt was not found.',
      );
    }
    let download: ProviderDownload;
    try {
      download = await this.dependencies.storage.run(
        async (context) =>
          await context.provider.download(context.credentials, record.externalItemId),
        { requestId: input.requestId, actorUserId: input.actor.userId },
      );
    } catch (error) {
      if (isStorageProviderError(error) && error.kind === 'not_found') {
        throw new AuthError(
          404,
          'DOCUMENT_MISSING_IN_STORAGE',
          'The file is missing from document storage. Ask an administrator to check storage.',
        );
      }
      throw error;
    }
    await appendAuditEvent(this.repositories.audit, this.now(), {
      actorUserId: input.actor.userId,
      action: AUDIT_ACTIONS.bookkeepingReceiptDownloaded,
      entityType: ENTRY,
      entityId: input.entryId,
      requestId: input.requestId,
      metadata: { entryId: input.entryId, receiptId: record.id },
    });
    return { fileName: record.fileName, contentType: record.contentType, download };
  }

  // -------------------------------------------------------------------------
  // Reports (TD-908, TD-909)
  // -------------------------------------------------------------------------

  /** Invoice payments received in the range, net of payment reversals (cash basis). */
  private async invoiceIncome(from: string, to: string): Promise<number> {
    const totals = await this.repositories.billingReports.collectionTotals({
      from,
      to,
      timezone: await this.timezone(),
      clientId: null,
      visibleClientIds: null,
    });
    return totals.collected.amountMinor - totals.reversed.amountMinor;
  }

  async profitAndLoss(
    actor: Actor,
    query: { readonly from: string; readonly to: string },
  ): Promise<ProfitAndLoss> {
    this.requirePermission(actor, 'bookkeeping.read');
    const [invoicePaymentsMinor, rows] = await Promise.all([
      this.invoiceIncome(query.from, query.to),
      this.repositories.bookkeepingEntries.totals(query),
    ]);
    const byCategory = (kind: EntryKind) => {
      const grouped = new Map<string, { categoryId: string; name: string; amountMinor: number }>();
      for (const row of rows) {
        if (row.kind === kind) {
          const existing = grouped.get(row.categoryId);
          grouped.set(row.categoryId, {
            categoryId: row.categoryId,
            name: row.categoryName,
            amountMinor: (existing?.amountMinor ?? 0) + row.amountMinor,
          });
        }
      }
      return [...grouped.values()].sort(
        (left, right) =>
          right.amountMinor - left.amountMinor || left.name.localeCompare(right.name),
      );
    };
    const otherIncomeByCategory = byCategory('income');
    const expensesByCategory = byCategory('expense');
    const otherIncomeMinor = otherIncomeByCategory.reduce((sum, row) => sum + row.amountMinor, 0);
    const expensesMinor = expensesByCategory.reduce((sum, row) => sum + row.amountMinor, 0);
    const incomeMinor = invoicePaymentsMinor + otherIncomeMinor;
    return {
      from: query.from,
      to: query.to,
      income: {
        invoicePaymentsMinor,
        otherIncomeMinor,
        totalMinor: incomeMinor,
        otherIncomeByCategory,
      },
      expenses: { totalMinor: expensesMinor, byCategory: expensesByCategory },
      netMinor: incomeMinor - expensesMinor,
    };
  }

  async monthlySummary(
    actor: Actor,
    query: { readonly from: string; readonly to: string },
  ): Promise<MonthlySummary> {
    this.requirePermission(actor, 'bookkeeping.read');
    const rows = await this.repositories.bookkeepingEntries.totals(query);
    const months = await Promise.all(
      monthsInRange(query.from, query.to).map(async (month) => {
        // Clip the month to the requested range so the months partition it exactly.
        const bounds = monthRangeOf(`${month}-01`);
        const from = bounds.from < query.from ? query.from : bounds.from;
        const to = bounds.to > query.to ? query.to : bounds.to;
        const invoicePaymentsMinor = await this.invoiceIncome(from, to);
        let otherIncomeMinor = 0;
        let expensesMinor = 0;
        for (const row of rows) {
          if (row.month === month) {
            if (row.kind === 'income') {
              otherIncomeMinor += row.amountMinor;
            } else {
              expensesMinor += row.amountMinor;
            }
          }
        }
        const incomeMinor = invoicePaymentsMinor + otherIncomeMinor;
        return {
          month,
          invoicePaymentsMinor,
          otherIncomeMinor,
          incomeMinor,
          expensesMinor,
          netMinor: incomeMinor - expensesMinor,
        };
      }),
    );
    const sum = (pick: (row: (typeof months)[number]) => number): number =>
      months.reduce((total, row) => total + pick(row), 0);
    return {
      from: query.from,
      to: query.to,
      months,
      totals: {
        invoicePaymentsMinor: sum((row) => row.invoicePaymentsMinor),
        otherIncomeMinor: sum((row) => row.otherIncomeMinor),
        incomeMinor: sum((row) => row.incomeMinor),
        expensesMinor: sum((row) => row.expensesMinor),
        netMinor: sum((row) => row.netMinor),
      },
    };
  }

  async unbilledReimbursable(
    actor: Actor,
    query: { readonly from: string; readonly to: string },
  ): Promise<UnbilledReimbursable> {
    this.requirePermission(actor, 'bookkeeping.read');
    const items = await this.repositories.bookkeepingEntries.unbilledReimbursable(query);
    return {
      items,
      totalMinor: items.reduce((sum, item) => sum + item.amountMinor, 0),
    };
  }

  /** A report as CSV, with the same filters as the screen. The export is audited. */
  async exportReport(input: {
    readonly actor: Actor;
    readonly report: BookkeepingReportName;
    readonly from: string;
    readonly to: string;
    readonly requestId: string;
  }): Promise<{ readonly fileName: string; readonly csv: string }> {
    this.requirePermission(input.actor, 'bookkeeping.read');
    const query = { from: input.from, to: input.to };
    const amount = (minor: number): string => formatMinorAsDecimal(minor);
    let csv: string;
    if (input.report === 'profit_and_loss') {
      const report = await this.profitAndLoss(input.actor, query);
      csv = buildCsv(
        ['Section', 'Line', 'Amount (PKR)'],
        [
          ['Income', 'Invoice payments', amount(report.income.invoicePaymentsMinor)],
          ...report.income.otherIncomeByCategory.map((row) => [
            'Income',
            row.name,
            amount(row.amountMinor),
          ]),
          ['Income', 'Total income', amount(report.income.totalMinor)],
          ...report.expenses.byCategory.map((row) => [
            'Expenses',
            row.name,
            amount(row.amountMinor),
          ]),
          ['Expenses', 'Total expenses', amount(report.expenses.totalMinor)],
          ['Net', 'Net result', amount(report.netMinor)],
        ],
      );
    } else if (input.report === 'monthly_summary') {
      const report = await this.monthlySummary(input.actor, query);
      csv = buildCsv(
        ['Month', 'Invoice payments', 'Other income', 'Total income', 'Expenses', 'Net'],
        [
          ...report.months.map((row) => [
            row.month,
            amount(row.invoicePaymentsMinor),
            amount(row.otherIncomeMinor),
            amount(row.incomeMinor),
            amount(row.expensesMinor),
            amount(row.netMinor),
          ]),
          [
            'Total',
            amount(report.totals.invoicePaymentsMinor),
            amount(report.totals.otherIncomeMinor),
            amount(report.totals.incomeMinor),
            amount(report.totals.expensesMinor),
            amount(report.totals.netMinor),
          ],
        ],
      );
    } else {
      const report = await this.unbilledReimbursable(input.actor, query);
      csv = buildCsv(
        ['Date', 'Vendor', 'Category', 'Client code', 'Client', 'Case code', 'Amount (PKR)'],
        report.items.map((item) => [
          item.entryDate,
          item.counterparty,
          item.categoryName,
          item.clientCode,
          item.clientDisplayName,
          item.caseCode,
          amount(item.amountMinor),
        ]),
      );
    }
    await appendAuditEvent(this.repositories.audit, this.now(), {
      actorUserId: input.actor.userId,
      action: AUDIT_ACTIONS.bookkeepingReportExported,
      entityType: 'bookkeeping_report',
      entityId: null,
      requestId: input.requestId,
      metadata: { report: input.report, from: input.from, to: input.to },
    });
    return {
      fileName: `${input.report.replaceAll('_', '-')}-${input.from}-to-${input.to}.csv`,
      csv,
    };
  }
}
