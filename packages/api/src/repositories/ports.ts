import type { SalesTaxJobRunRecord, SalesTaxSettingsRecord } from '../domain/sales-tax/types.js';
import type {
  ActivationPurpose,
  ActivationTokenRecord,
  AuditEventRecord,
  FirmLogoImage,
  FirmRecord,
  LoginAttemptRecord,
  LoginChallengeRecord,
  MfaCredentialRecord,
  RecoveryCodeRecord,
  RoleRecord,
  SessionRecord,
  UserRecord,
} from '../domain/auth/types.js';
import type {
  AopMemberRecord,
  ClientChanges,
  ClientContactRecord,
  ClientListFilter,
  ClientListPage,
  ClientRecord,
  DuplicateCandidate,
  DuplicateCandidateQuery,
} from '../domain/clients/types.js';
import type {
  ServiceCategoryChanges,
  ServiceCategoryRecord,
  ServiceTypeChanges,
  ServiceTypeRecord,
  WorkflowTemplateRecord,
  WorkflowVersionRecord,
} from '../domain/catalog/types.js';
import type {
  CaseChecklistItemRecord,
  CaseDetailChanges,
  CaseListFilter,
  CaseListPage,
  CaseQueryFilter,
  CaseStatusHistoryRecord,
  ChecklistItemChanges,
  TaxCaseRecord,
} from '../domain/cases/types.js';
import type {
  ReconciliationRunRecord,
  StorageConnectionChanges,
  StorageConnectionRecord,
  StorageOAuthStateRecord,
} from '../domain/storage/types.js';
import type {
  DocumentChanges,
  DocumentListFilter,
  DocumentListPage,
  DocumentRecord,
  DocumentUploadChanges,
  DocumentUploadRecord,
} from '../domain/documents/types.js';
import type {
  BillingDocumentRecord,
  IdempotencyBegin,
  InvoiceBalance,
  InvoiceDraftChanges,
  InvoiceFinalization,
  InvoiceItemRecord,
  InvoiceLineSnapshot,
  InvoiceListFilter,
  InvoiceListPage,
  InvoiceRecord,
  InvoiceVoiding,
  PaymentRecord,
  PaymentReversalRecord,
} from '../domain/billing/types.js';
import type {
  ImportBatchChanges,
  ImportBatchListCursor,
  ImportBatchRecord,
  ImportEntityRef,
  ImportLineageSample,
  ImportReconciliationTotals,
  ImportRowDecisionRecord,
  ImportRowFilter,
  ImportRowOutcomeInput,
  ImportRowPlan,
  ImportRowRecord,
  ImportRowTotals,
} from '../domain/imports/types.js';
import type {
  CategoryRecord,
  DraftChanges,
  EntryListFilter,
  EntryPage,
  EntryRecord,
  EntryTotalRow,
  EntryWrite,
  ReceiptRecord,
  SettingsRecord,
  UnbilledReimbursableRow,
} from '../domain/bookkeeping/types.js';
import type { BillingPdfState, EntryKind, ImportKind, WorkflowDefinition } from '@taxdesk/shared';

export interface PaginatedAuditEvents {
  readonly events: readonly AuditEventRecord[];
  readonly nextCursor: string | null;
}

export interface FirmRepository {
  get(): Promise<FirmRecord | null>;
  create(input: {
    readonly id: string;
    readonly firmName: string;
    readonly timezone: string;
    readonly createdAt: string;
  }): Promise<FirmRecord>;
  completeBootstrap(id: string, at: string): Promise<void>;
  updateSettings(input: {
    readonly id: string;
    readonly firmName: string;
    readonly timezone: string;
    readonly currency: string;
    readonly invoicePrefix: string;
    readonly receiptPrefix: string;
    readonly documentMaxUploadBytes: number;
    readonly dueSoonDays: number;
    readonly expectedVersion: number;
    readonly updatedAt: string;
  }): Promise<FirmRecord | null>;
  getLogo(): Promise<FirmLogoImage | null>;
  /** Stores or replaces the logo and bumps the settings version; `null` on a stale version. */
  setLogo(input: {
    readonly id: string;
    readonly contentType: FirmLogoImage['contentType'];
    readonly bytes: Uint8Array;
    readonly sha256: string;
    readonly updatedByUserId: string;
    readonly expectedVersion: number;
    readonly updatedAt: string;
  }): Promise<FirmRecord | null>;
  /** Deletes the logo and bumps the settings version; `null` on a stale version. */
  removeLogo(input: {
    readonly id: string;
    readonly expectedVersion: number;
    readonly updatedAt: string;
  }): Promise<FirmRecord | null>;
}

export interface UserRepository {
  findById(id: string): Promise<UserRecord | null>;
  findByUsername(username: string): Promise<UserRecord | null>;
  list(): Promise<UserRecord[]>;
  create(input: {
    readonly id: string;
    readonly username: string;
    readonly displayName: string;
    readonly passwordHash: string | null;
    readonly passwordHashVersion: number | null;
    readonly status: UserRecord['status'];
    readonly createdAt: string;
  }): Promise<UserRecord>;
  updatePassword(input: {
    readonly userId: string;
    readonly passwordHash: string;
    readonly passwordHashVersion: number;
    readonly at: string;
  }): Promise<void>;
  activateWithPassword(input: {
    readonly userId: string;
    readonly passwordHash: string;
    readonly passwordHashVersion: number;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<UserRecord | null>;
  updateStatus(input: {
    readonly userId: string;
    readonly status: 'active' | 'deactivated';
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<UserRecord | null>;
  bumpVersion(input: {
    readonly userId: string;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<UserRecord | null>;
  setMfaEnrolledAt(userId: string, at: string | null): Promise<void>;
  touchLastLogin(userId: string, at: string): Promise<void>;
  countActiveAdministrators(): Promise<number>;
}

export interface RoleRepository {
  seedBuiltInRoles(at: string): Promise<void>;
  listRoles(): Promise<RoleRecord[]>;
  rolesForUser(userId: string): Promise<RoleRecord[]>;
  permissionsForUser(userId: string): Promise<string[]>;
  replaceRoles(input: {
    readonly userId: string;
    readonly roleKeys: readonly string[];
    readonly assignedAt: string;
    readonly assignedBy: string | null;
  }): Promise<void>;
}

export interface SessionRepository {
  create(record: SessionRecord): Promise<void>;
  findByTokenHash(tokenHash: string): Promise<SessionRecord | null>;
  touch(id: string, lastSeenAt: string, idleExpiresAt: string): Promise<void>;
  markMfaVerified(id: string, at: string): Promise<void>;
  revoke(id: string, at: string): Promise<void>;
  revokeAllForUser(input: {
    readonly userId: string;
    readonly at: string;
    readonly exceptSessionId?: string;
  }): Promise<number>;
}

export interface ActivationTokenRepository {
  create(record: ActivationTokenRecord): Promise<void>;
  findByTokenHash(tokenHash: string): Promise<ActivationTokenRecord | null>;
  consume(id: string, at: string): Promise<boolean>;
  invalidateForUser(input: {
    readonly userId: string;
    readonly purpose: ActivationPurpose;
    readonly at: string;
  }): Promise<number>;
}

export interface LoginChallengeRepository {
  create(record: LoginChallengeRecord): Promise<void>;
  findByTokenHash(tokenHash: string): Promise<LoginChallengeRecord | null>;
  consume(id: string, at: string): Promise<boolean>;
  invalidateForUser(userId: string, at: string): Promise<number>;
}

export interface MfaRepository {
  getCredential(userId: string): Promise<MfaCredentialRecord | null>;
  upsertUnconfirmed(input: {
    readonly userId: string;
    readonly secretCiphertext: string;
    readonly keyVersion: number;
    readonly at: string;
  }): Promise<void>;
  confirm(userId: string, at: string): Promise<boolean>;
  deleteForUser(userId: string): Promise<void>;
  listRecoveryCodes(userId: string): Promise<RecoveryCodeRecord[]>;
  replaceRecoveryCodes(userId: string, records: readonly RecoveryCodeRecord[]): Promise<void>;
  consumeRecoveryCode(userId: string, codeHash: string, at: string): Promise<boolean>;
  countUnusedRecoveryCodes(userId: string): Promise<number>;
}

/** Audit explorer filter (TD-604). Dates are firm-calendar days, inclusive. */
export interface AuditSearchFilter {
  readonly actorUserId: string | null;
  readonly from: string | null;
  readonly to: string | null;
  /** Timezone the `from`/`to` days are read in. */
  readonly timezone: string;
  /** An exact action, or a prefix ending in `.*`. */
  readonly action: string | null;
  readonly entityType: string | null;
  readonly entityId: string | null;
  readonly requestId: string | null;
  readonly limit: number;
  readonly cursor: string | null;
}

export interface AuditRepository {
  append(record: AuditEventRecord): Promise<void>;
  /** Newest first. */
  search(filter: AuditSearchFilter): Promise<PaginatedAuditEvents>;
  list(input: {
    readonly limit: number;
    readonly cursor: string | null;
  }): Promise<PaginatedAuditEvents>;
  /** One record's history, newest first (client activity). */
  listForEntity(input: {
    readonly entityType: string;
    readonly entityId: string;
    readonly limit: number;
    readonly cursor: string | null;
  }): Promise<PaginatedAuditEvents>;
}

/**
 * Raised by a client repository when a write would duplicate a CNIC or NTN
 * blind index (a concurrent create, or an update to an existing identifier).
 */
export class DuplicateClientIdentifierError extends Error {
  constructor() {
    super('A client with this identifier already exists.');
    this.name = 'DuplicateClientIdentifierError';
  }
}

export interface ClientRepository {
  /** Draws the next client-code number. Numbers are never reused. */
  nextClientNumber(): Promise<number>;
  /**
   * Clients registered for GST or PST, archived ones included, ordered by ID
   * (Epic 10 monthly job). The job skips and reports archived clients, and
   * compares each flag's date itself, in the firm timezone.
   */
  listSalesTaxRegistered(registration: 'gst' | 'pst'): Promise<ClientRecord[]>;
  create(client: ClientRecord, contacts: readonly ClientContactRecord[]): Promise<void>;
  findById(id: string): Promise<ClientRecord | null>;
  /** Exact client code (`CL-00001`), archived clients included. */
  findByCode(clientCode: string): Promise<ClientRecord | null>;
  findByIds(ids: readonly string[]): Promise<ClientRecord[]>;
  /** Every member (archived included) of the given group heads. */
  listMembers(parentIds: readonly string[]): Promise<ClientRecord[]>;
  /**
   * Locks the given client rows (`FOR UPDATE`, in ID order so two group
   * changes never deadlock) and returns their current values. Use inside a
   * unit of work before checking the one-level group rule.
   */
  lockForGrouping(ids: readonly string[]): Promise<ClientRecord[]>;
  listContacts(clientIds: readonly string[]): Promise<ClientContactRecord[]>;
  /** Optimistic update; `null` when `expectedVersion` is stale or the client is missing. */
  update(input: {
    readonly id: string;
    readonly changes: ClientChanges;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<ClientRecord | null>;
  replaceContacts(clientId: string, contacts: readonly ClientContactRecord[]): Promise<void>;
  /**
   * Archives (`archivedAt` set) or restores (`null`); `null` result when stale.
   * A close records `closedOn` and `closingRemarks` with the archive (TD-209);
   * a restore clears them.
   */
  setArchived(input: {
    readonly id: string;
    readonly archivedAt: string | null;
    readonly closedOn: string | null;
    readonly closingRemarks: string | null;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<ClientRecord | null>;
  list(filter: ClientListFilter): Promise<ClientListPage>;
  findDuplicateCandidates(query: DuplicateCandidateQuery): Promise<DuplicateCandidate[]>;
  /** Members of the given AOPs (TD-208), archived clients included. */
  listAopMembers(aopClientIds: readonly string[]): Promise<AopMemberRecord[]>;
  /** The AOP memberships of the given individuals (TD-208), archived AOPs included. */
  listAopMemberships(memberClientIds: readonly string[]): Promise<AopMemberRecord[]>;
  /**
   * Replaces an AOP's whole member list. Raises `AopMemberRuleError` when the
   * database rejects a link (a non-AOP owner or a non-individual member).
   */
  replaceAopMembers(aopClientId: string, members: readonly AopMemberRecord[]): Promise<void>;
}

/**
 * Raised by a client repository when the database rejects an AOP member link:
 * the owner is not an AOP, the member is not an individual, or the AOP lists
 * itself (TD-208 backstop).
 */
export class AopMemberRuleError extends Error {
  constructor() {
    super('The AOP member link breaks the client type rule.');
    this.name = 'AopMemberRuleError';
  }
}

/**
 * Raised by a client repository when the database rejects a group link: a
 * client as its own parent, a parent that has a parent, or a parent given to
 * a client that has members (TD-207 backstop).
 */
export class ClientGroupRuleError extends Error {
  constructor() {
    super('The client group link breaks the one-level group rule.');
    this.name = 'ClientGroupRuleError';
  }
}

/** Raised when a write would duplicate a unique name (service type, category, or template). */
export class DuplicateNameError extends Error {
  constructor() {
    super('The name is already in use.');
    this.name = 'DuplicateNameError';
  }
}

/** Raised when a template already has a draft version. */
export class DraftExistsError extends Error {
  constructor() {
    super('The template already has a draft.');
    this.name = 'DraftExistsError';
  }
}

export interface ServiceTypeRepository {
  create(record: ServiceTypeRecord): Promise<void>;
  findById(id: string): Promise<ServiceTypeRecord | null>;
  /** Ordered by name. */
  list(state: 'active' | 'archived' | 'all'): Promise<ServiceTypeRecord[]>;
  update(input: {
    readonly id: string;
    readonly changes: ServiceTypeChanges;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<ServiceTypeRecord | null>;
  setArchived(input: {
    readonly id: string;
    readonly archivedAt: string | null;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<ServiceTypeRecord | null>;
}

export interface ServiceCategoryRepository {
  create(record: ServiceCategoryRecord): Promise<void>;
  findById(id: string): Promise<ServiceCategoryRecord | null>;
  /**
   * Reads and share-locks a category for the rest of the transaction, so a
   * concurrent archive waits for (and then sees) a service written against it.
   */
  lockById(id: string): Promise<ServiceCategoryRecord | null>;
  /** Ordered by sort order, then name. */
  list(state: 'active' | 'archived' | 'all'): Promise<ServiceCategoryRecord[]>;
  /** Active services per category; categories without any are absent. */
  activeServiceCounts(): Promise<ReadonlyMap<string, number>>;
  update(input: {
    readonly id: string;
    readonly changes: ServiceCategoryChanges;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<ServiceCategoryRecord | null>;
  /**
   * Archives or restores. Archiving locks the row and is refused with
   * `CategoryInUseError` while the category has active services.
   */
  setArchived(input: {
    readonly id: string;
    readonly archivedAt: string | null;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<ServiceCategoryRecord | null>;
}

/** Raised when archiving a category that still has active services. */
export class CategoryInUseError extends Error {
  constructor(readonly activeServices: number) {
    super('The category has active services.');
    this.name = 'CategoryInUseError';
  }
}

export interface WorkflowTemplateRepository {
  create(template: WorkflowTemplateRecord, draft: WorkflowVersionRecord): Promise<void>;
  findTemplate(id: string): Promise<WorkflowTemplateRecord | null>;
  /** Ordered by name. */
  listTemplates(): Promise<WorkflowTemplateRecord[]>;
  updateTemplate(input: {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<WorkflowTemplateRecord | null>;
  /** Versions of the given templates, ordered by template then version number. */
  listVersions(templateIds: readonly string[]): Promise<WorkflowVersionRecord[]>;
  findVersion(id: string): Promise<WorkflowVersionRecord | null>;
  /** The template's highest-numbered published version, or `null` if none. */
  findLatestPublishedVersion(templateId: string): Promise<WorkflowVersionRecord | null>;
  /** Throws `DraftExistsError` when the template already has a draft. */
  createVersion(record: WorkflowVersionRecord): Promise<void>;
  /** Replaces a draft's definition; `null` when stale or no longer a draft. */
  updateDraft(input: {
    readonly id: string;
    readonly definition: WorkflowDefinition;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<WorkflowVersionRecord | null>;
  /** Publishes a draft; `null` when stale or no longer a draft. */
  publish(input: {
    readonly id: string;
    readonly publishedBy: string;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<WorkflowVersionRecord | null>;
}

export interface CaseRepository {
  /** Draws the next case-code number. Numbers are never reused. */
  nextCaseNumber(): Promise<number>;
  /**
   * Serializes case creation for one client inside the current transaction,
   * so two concurrent creates cannot both pass the duplicate check.
   */
  lockClientForCaseCreation(clientId: string): Promise<void>;
  /**
   * Cases for the client and service that are not closed or archived, for the
   * same tax period when `taxPeriod` is set (a monthly service), otherwise for
   * the same tax year.
   */
  findActiveDuplicates(input: {
    readonly clientId: string;
    readonly serviceTypeId: string;
    readonly taxYear: number;
    readonly taxPeriod: string | null;
  }): Promise<TaxCaseRecord[]>;
  /**
   * Every case of the client and service for a tax period, closed and archived
   * ones included. The monthly job opens a case only when there is none.
   */
  findForPeriod(input: {
    readonly clientId: string;
    readonly serviceTypeId: string;
    readonly taxPeriod: string;
  }): Promise<TaxCaseRecord[]>;
  /**
   * How many cases of the client are open: not archived, completed, or
   * cancelled. A client with open cases cannot be closed (TD-209).
   */
  countOpenForClient(clientId: string): Promise<number>;
  /** Whether any case (archived included) uses the service. */
  serviceHasCases(serviceTypeId: string): Promise<boolean>;
  create(
    record: TaxCaseRecord,
    initialStatus: CaseStatusHistoryRecord,
    items: readonly CaseChecklistItemRecord[],
  ): Promise<void>;
  findById(id: string): Promise<TaxCaseRecord | null>;
  /** Exact case code (`TC-00001`), archived cases included. */
  findByCode(caseCode: string): Promise<TaxCaseRecord | null>;
  /** Reads and row-locks a case for the rest of the transaction. */
  lockById(id: string): Promise<TaxCaseRecord | null>;
  updateDetails(input: {
    readonly id: string;
    readonly changes: CaseDetailChanges;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<TaxCaseRecord | null>;
  /**
   * Appends the history row and moves the case to its status in one step;
   * `null` (and nothing written) when the expected version is stale.
   */
  transition(input: {
    readonly entry: CaseStatusHistoryRecord;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<TaxCaseRecord | null>;
  archive(input: {
    readonly id: string;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<TaxCaseRecord | null>;
  /** Ordered by case then position. */
  listItems(caseIds: readonly string[]): Promise<CaseChecklistItemRecord[]>;
  updateItem(input: {
    readonly caseId: string;
    readonly itemId: string;
    readonly changes: ChecklistItemChanges;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<CaseChecklistItemRecord | null>;
  /** Oldest first. */
  listStatusHistory(caseId: string): Promise<CaseStatusHistoryRecord[]>;
  list(filter: CaseListFilter): Promise<CaseListPage>;
  count(filter: CaseQueryFilter): Promise<number>;
}

/**
 * Raised when the monthly job would open a second automatic case for the same
 * client, service, and period (`tax_cases_automatic_period_key`).
 */
export class DuplicateAutomaticCaseError extends Error {
  constructor() {
    super('An automatic case already exists for this client, service, and period.');
    this.name = 'DuplicateAutomaticCaseError';
  }
}

/** The deployment's single storage connection (TD-402–TD-404). */
export interface StorageConnectionRepository {
  get(): Promise<StorageConnectionRecord | null>;
  /**
   * Reads and row-locks the connection for the rest of the transaction, so a
   * token refresh or disconnect is serialized with every other writer.
   */
  lock(): Promise<StorageConnectionRecord | null>;
  /** Inserts the singleton row; throws if one already exists. */
  create(record: StorageConnectionRecord): Promise<void>;
  /** Optimistic update; `null` when `expectedVersion` is stale. */
  update(input: {
    readonly id: string;
    readonly changes: StorageConnectionChanges;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<StorageConnectionRecord | null>;
}

export interface StorageOAuthStateRepository {
  create(record: StorageOAuthStateRecord): Promise<void>;
  findByStateHash(stateHash: string): Promise<StorageOAuthStateRecord | null>;
  /** Marks a state consumed; `false` when it was already consumed (single use). */
  consume(id: string, at: string): Promise<boolean>;
  pruneBefore(before: string): Promise<number>;
}

/** Raised when a second document would be created from the same upload. */
export class DuplicateDocumentUploadError extends Error {
  constructor() {
    super('A document already exists for this upload.');
    this.name = 'DuplicateDocumentUploadError';
  }
}

export interface DocumentRepository {
  /** Throws `DuplicateDocumentUploadError` when `uploadId` already produced a document. */
  create(record: DocumentRecord): Promise<void>;
  findById(id: string): Promise<DocumentRecord | null>;
  findByUploadId(uploadId: string): Promise<DocumentRecord | null>;
  /** Reads and row-locks a document for the rest of the transaction. */
  lockById(id: string): Promise<DocumentRecord | null>;
  update(input: {
    readonly id: string;
    readonly changes: DocumentChanges;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<DocumentRecord | null>;
  /** Newest first (`uploadedAt` desc, `id` desc). */
  list(filter: DocumentListFilter): Promise<DocumentListPage>;
  /** Non-deleted documents linked to any of the checklist items. */
  listForChecklistItems(itemIds: readonly string[]): Promise<DocumentRecord[]>;
  /**
   * A page of non-deleted documents for reconciliation, ordered by `id`,
   * starting after `afterId`.
   */
  listForReconciliation(input: {
    readonly afterId: string | null;
    readonly limit: number;
  }): Promise<DocumentRecord[]>;
}

export interface DocumentUploadRepository {
  create(record: DocumentUploadRecord): Promise<void>;
  findById(id: string): Promise<DocumentUploadRecord | null>;
  /** The upload a user already started with this request ID (idempotent create). */
  findByRequest(createdBy: string, requestId: string): Promise<DocumentUploadRecord | null>;
  lockById(id: string): Promise<DocumentUploadRecord | null>;
  update(input: {
    readonly id: string;
    readonly changes: DocumentUploadChanges;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<DocumentUploadRecord | null>;
}

export interface ReconciliationRunRepository {
  append(record: ReconciliationRunRecord): Promise<void>;
  /** Newest first. */
  listRecent(limit: number): Promise<ReconciliationRunRecord[]>;
}

/** Raised when two invoices or payments would share a number (a counter bug). */
export class DuplicateBillingNumberError extends Error {
  constructor() {
    super('The billing number is already in use.');
    this.name = 'DuplicateBillingNumberError';
  }
}

/**
 * Raised by an invoice repository when the database rejects a combined group
 * invoice (TD-511 backstop): a line for a client outside the group, a line
 * case of another client, or a finalization whose group changed or whose
 * lines lack their client snapshot. The service checks the same rules first.
 */
export class CombinedInvoiceRuleError extends Error {
  constructor() {
    super('The combined invoice breaks the group line rules.');
    this.name = 'CombinedInvoiceRuleError';
  }
}

export interface InvoiceRepository {
  /** Inserts a draft and its line items. */
  create(record: InvoiceRecord, items: readonly InvoiceItemRecord[]): Promise<void>;
  findById(id: string): Promise<InvoiceRecord | null>;
  /** Reads and row-locks an invoice for the rest of the transaction. */
  lockById(id: string): Promise<InvoiceRecord | null>;
  /** Ordered by position. */
  listItems(invoiceId: string): Promise<InvoiceItemRecord[]>;
  /**
   * Replaces a draft's content and line items; `null` (and nothing written)
   * when `expectedVersion` is stale or the invoice is no longer a draft.
   */
  replaceDraft(input: {
    readonly id: string;
    readonly changes: InvoiceDraftChanges;
    readonly items: readonly InvoiceItemRecord[];
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<InvoiceRecord | null>;
  /**
   * Copies each combined-invoice line's client code and name onto the line
   * (TD-511). Called inside finalization while the invoice is still a draft
   * and row-locked; the lines are frozen once it is finalized.
   */
  snapshotLines(invoiceId: string, snapshots: readonly InvoiceLineSnapshot[]): Promise<void>;
  /** Draft → finalized with its number; `null` when stale or not a draft. */
  finalize(input: {
    readonly id: string;
    readonly finalization: InvoiceFinalization;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<InvoiceRecord | null>;
  /** Draft/finalized → void. The caller holds the row lock and has checked the version. */
  void(input: {
    readonly id: string;
    readonly voiding: InvoiceVoiding;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<InvoiceRecord>;
  /** Applies a recalculated balance to a row-locked invoice and bumps its version. */
  applyBalance(input: {
    readonly id: string;
    readonly balance: InvoiceBalance;
    readonly at: string;
  }): Promise<InvoiceRecord>;
  /** Records PDF generation state without bumping the invoice version. */
  setPdf(input: {
    readonly id: string;
    readonly state: BillingPdfState;
    readonly documentId: string | null;
    readonly at: string;
  }): Promise<void>;
  /** Newest first (`createdAt` desc, `id` desc). */
  list(filter: InvoiceListFilter): Promise<InvoiceListPage>;
  /**
   * Totals of the finalized invoices of the given clients (group billing,
   * TD-207). Drafts and void invoices are not counted.
   */
  finalizedTotals(clientIds: readonly string[]): Promise<FinalizedInvoiceTotals>;
}

export interface FinalizedInvoiceTotals {
  readonly invoiceCount: number;
  readonly invoicedMinor: number;
  readonly paidMinor: number;
  readonly outstandingMinor: number;
}

/** Money totals for the billing report and dashboard (TD-601, TD-603). */
export interface InvoiceTotalsFilter {
  readonly issuedFrom: string | null;
  readonly issuedTo: string | null;
  /** Firm-calendar today; an invoice is overdue when its due date is before it. */
  readonly today: string;
  readonly clientId: string | null;
  /** Empty array means no invoice is visible. */
  readonly visibleClientIds: readonly string[] | null;
}

export interface CollectionTotalsFilter {
  readonly from: string;
  readonly to: string;
  /** Timezone a reversal's timestamp is read in to find its calendar day. */
  readonly timezone: string;
  readonly clientId: string | null;
  readonly visibleClientIds: readonly string[] | null;
}

export interface CountAmount {
  readonly count: number;
  readonly amountMinor: number;
}

export interface BillingReportRepository {
  /** Finalized invoices only; void and draft invoices never count. */
  invoiceTotals(filter: InvoiceTotalsFilter): Promise<{
    readonly invoiced: CountAmount;
    readonly outstanding: CountAmount;
    readonly overdue: CountAmount;
  }>;
  collectionTotals(filter: CollectionTotalsFilter): Promise<{
    readonly collected: CountAmount;
    readonly reversed: CountAmount;
  }>;
}

/** Raised when an entry already has its one reversal (the database backstop). */
export class DuplicateReversalError extends Error {
  constructor() {
    super('This entry has already been reversed.');
    this.name = 'DuplicateReversalError';
  }
}

export interface BookkeepingCategoryRepository {
  /** Throws `DuplicateNameError` when the kind already has a category of that name. */
  create(record: CategoryRecord): Promise<void>;
  findById(id: string): Promise<CategoryRecord | null>;
  list(filter: {
    readonly kind: EntryKind | null;
    readonly state: 'active' | 'archived' | 'all';
  }): Promise<CategoryRecord[]>;
  /** Renames; throws `DuplicateNameError`. `null` on a stale version. */
  rename(input: {
    readonly id: string;
    readonly name: string;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<CategoryRecord | null>;
  setArchived(input: {
    readonly id: string;
    readonly archivedAt: string | null;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<CategoryRecord | null>;
}

export interface BookkeepingEntryRepository {
  /** Inserts a draft, or a posted reversal. Throws `DuplicateReversalError`. */
  create(record: EntryWrite): Promise<void>;
  findById(id: string): Promise<EntryRecord | null>;
  /** Reads and row-locks an entry for the rest of the transaction. */
  lockById(id: string): Promise<EntryRecord | null>;
  /** The reversal entry of `id`, if any. */
  findReversalOf(id: string): Promise<EntryRecord | null>;
  /** Edits a draft; `null` on a stale version or when the entry is not a draft. */
  updateDraft(input: {
    readonly id: string;
    readonly changes: DraftChanges;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<EntryRecord | null>;
  /** Deletes a draft; `false` on a stale version or when the entry is not a draft. */
  deleteDraft(input: { readonly id: string; readonly expectedVersion: number }): Promise<boolean>;
  /** Posts a draft; `null` on a stale version or when the entry is not a draft. */
  post(input: {
    readonly id: string;
    readonly postedBy: string;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<EntryRecord | null>;
  /** Newest first (`entryDate` desc, `id` desc). */
  list(filter: EntryListFilter): Promise<EntryPage>;
  counterpartySuggestions(input: {
    readonly kind: EntryKind;
    readonly prefix: string;
    readonly limit: number;
  }): Promise<string[]>;
  /** Posted entries by month, kind, and category; reversals subtract. */
  totals(input: { readonly from: string; readonly to: string }): Promise<EntryTotalRow[]>;
  unbilledReimbursable(input: {
    readonly from: string;
    readonly to: string;
  }): Promise<UnbilledReimbursableRow[]>;
}

export interface BookkeepingReceiptRepository {
  create(record: ReceiptRecord): Promise<void>;
  findById(id: string): Promise<ReceiptRecord | null>;
  /** Oldest first. */
  listForEntry(entryId: string): Promise<ReceiptRecord[]>;
}

export interface BookkeepingSettingsRepository {
  get(): Promise<SettingsRecord>;
  /** Reads and row-locks the settings for the rest of the transaction. */
  lock(): Promise<SettingsRecord>;
  update(input: {
    readonly fiscalYearStartMonth: number;
    readonly lockedThrough: string | null;
    readonly updatedBy: string;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<SettingsRecord | null>;
}

export interface PaymentRepository {
  create(record: PaymentRecord): Promise<void>;
  findById(id: string): Promise<PaymentRecord | null>;
  /** Oldest first. */
  listForInvoice(invoiceId: string): Promise<PaymentRecord[]>;
  setReceiptPdf(input: {
    readonly id: string;
    readonly state: BillingPdfState;
    readonly documentId: string | null;
    readonly at: string;
  }): Promise<void>;
  appendReversal(record: PaymentReversalRecord): Promise<void>;
  /** Oldest first. */
  listReversalsForInvoice(invoiceId: string): Promise<PaymentReversalRecord[]>;
}

export interface BillingDocumentRepository {
  create(record: BillingDocumentRecord): Promise<void>;
  findById(id: string): Promise<BillingDocumentRecord | null>;
}

export interface NumberSequenceRepository {
  /**
   * Draws the next gapless number. The counter row is locked by the calling
   * transaction, so a rollback returns the number and concurrent callers
   * queue instead of skipping or repeating one.
   */
  next(key: 'invoice' | 'receipt'): Promise<number>;
}

export interface IdempotencyRepository {
  /**
   * Claims `(actor, scope, key)` for this transaction. A concurrent claim of
   * the same key waits for the first transaction to finish, then sees its
   * stored response (`replay`) or, if it rolled back, claims the key itself.
   */
  begin(input: {
    readonly actorUserId: string;
    readonly scope: string;
    readonly key: string;
    readonly requestHash: string;
    readonly at: string;
  }): Promise<IdempotencyBegin>;
  /** Stores the outcome so a retry returns it unchanged. */
  complete(input: {
    readonly actorUserId: string;
    readonly scope: string;
    readonly key: string;
    readonly resourceId: string | null;
    readonly response: unknown;
  }): Promise<void>;
}

/** Raised when a second open batch would hold the same source checksum. */
export class DuplicateImportSourceError extends Error {
  constructor() {
    super('An open import batch already holds this file.');
    this.name = 'DuplicateImportSourceError';
  }
}

/** Raised when a second row would create a record for the same external reference. */
export class DuplicateImportLineageError extends Error {
  constructor() {
    super('This external reference already created a record.');
    this.name = 'DuplicateImportLineageError';
  }
}

/** CSV import batches, their row plans, and committed lineage (TD-702–TD-706). */
export interface ImportRepository {
  /** Draws the next batch-code number. Numbers are never reused. */
  nextBatchNumber(): Promise<number>;
  /** Throws `DuplicateImportSourceError` when an open batch has the checksum. */
  createBatch(batch: ImportBatchRecord, rows: readonly ImportRowPlan[]): Promise<void>;
  findBatch(id: string): Promise<ImportBatchRecord | null>;
  /** Reads and row-locks a batch for the rest of the transaction. */
  lockBatch(id: string): Promise<ImportBatchRecord | null>;
  /** The batch that is not discarded and holds this checksum. */
  findOpenBySourceChecksum(checksum: string): Promise<ImportBatchRecord | null>;
  /** Optimistic update; `null` when `expectedVersion` is stale. */
  updateBatch(input: {
    readonly id: string;
    readonly changes: ImportBatchChanges;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<ImportBatchRecord | null>;
  /** Newest first. */
  listBatches(input: {
    readonly limit: number;
    readonly after: ImportBatchListCursor | null;
  }): Promise<{ readonly batches: readonly ImportBatchRecord[]; readonly hasMore: boolean }>;
  /** Ordered by row number. */
  listRows(
    filter: ImportRowFilter,
  ): Promise<{ readonly rows: readonly ImportRowRecord[]; readonly hasMore: boolean }>;
  /** Every row of a batch, ordered by row number (at most the row limit). */
  allRows(batchId: string): Promise<ImportRowRecord[]>;
  findRow(batchId: string, rowNumber: number): Promise<ImportRowRecord | null>;
  /**
   * Replaces the plan of rows that have no outcome yet. A row's decision is
   * kept only while the row is still a review; otherwise it is cleared.
   */
  replanRows(batchId: string, rows: readonly ImportRowPlan[], at: string): Promise<void>;
  /** Records a decision on a review row; `null` when the row version is stale. */
  decideRow(input: {
    readonly batchId: string;
    readonly rowNumber: number;
    readonly decision: ImportRowDecisionRecord;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<ImportRowRecord | null>;
  /** Rows without an outcome, ordered by row number. */
  pendingRows(batchId: string, limit: number): Promise<ImportRowRecord[]>;
  /**
   * Writes a row's outcome and lineage once. Throws
   * `DuplicateImportLineageError` if another row already created a record for
   * the same external reference.
   */
  recordOutcome(input: ImportRowOutcomeInput): Promise<void>;
  /** The newest committed record linked to an external reference. */
  findLineage(kind: ImportKind, externalRef: string): Promise<ImportEntityRef | null>;
  /** Outcome counts and amounts of one batch (reconciliation summary). */
  rowTotals(batchId: string): Promise<ImportRowTotals>;
  reconciliationTotals(): Promise<ImportReconciliationTotals>;
  /** A random sample of committed rows with a linked record. */
  sampleLineage(limit: number): Promise<ImportLineageSample[]>;
}

export interface LoginAttemptRepository {
  record(record: LoginAttemptRecord): Promise<void>;
  countFailures(input: {
    readonly accountKey: string;
    readonly networkKey: string;
    readonly since: string;
  }): Promise<{ readonly accountFailures: number; readonly networkFailures: number }>;
  pruneBefore(before: string): Promise<number>;
}

/** Sales tax registration mapping and monthly job runs (Epic 10). */
export interface SalesTaxRepository {
  getSettings(): Promise<SalesTaxSettingsRecord>;
  /** `null` (nothing written) when the expected version is stale. */
  updateSettings(input: {
    readonly gstServiceTypeId: string | null;
    readonly pstServiceTypeId: string | null;
    readonly updatedBy: string;
    readonly expectedVersion: number;
    readonly at: string;
  }): Promise<SalesTaxSettingsRecord | null>;
  /** Runs are written once, when they finish, and never change. */
  insertRun(record: SalesTaxJobRunRecord): Promise<void>;
  findRun(id: string): Promise<SalesTaxJobRunRecord | null>;
  /** Newest first. */
  listRuns(limit: number): Promise<SalesTaxJobRunRecord[]>;
  lastSucceededAt(): Promise<string | null>;
}

export interface Repositories {
  readonly firm: FirmRepository;
  readonly users: UserRepository;
  readonly roles: RoleRepository;
  readonly sessions: SessionRepository;
  readonly activationTokens: ActivationTokenRepository;
  readonly loginChallenges: LoginChallengeRepository;
  readonly mfa: MfaRepository;
  readonly audit: AuditRepository;
  readonly loginAttempts: LoginAttemptRepository;
  readonly clients: ClientRepository;
  readonly serviceTypes: ServiceTypeRepository;
  readonly serviceCategories: ServiceCategoryRepository;
  readonly workflowTemplates: WorkflowTemplateRepository;
  readonly cases: CaseRepository;
  readonly storageConnections: StorageConnectionRepository;
  readonly storageOAuthStates: StorageOAuthStateRepository;
  readonly documents: DocumentRepository;
  readonly documentUploads: DocumentUploadRepository;
  readonly reconciliationRuns: ReconciliationRunRepository;
  readonly invoices: InvoiceRepository;
  readonly payments: PaymentRepository;
  readonly billingDocuments: BillingDocumentRepository;
  readonly numberSequences: NumberSequenceRepository;
  readonly idempotency: IdempotencyRepository;
  readonly billingReports: BillingReportRepository;
  readonly bookkeepingCategories: BookkeepingCategoryRepository;
  readonly bookkeepingEntries: BookkeepingEntryRepository;
  readonly bookkeepingReceipts: BookkeepingReceiptRepository;
  readonly bookkeepingSettings: BookkeepingSettingsRepository;
  readonly imports: ImportRepository;
  readonly salesTax: SalesTaxRepository;
}

/**
 * Runs a set of repository operations in one database transaction. In-memory
 * repositories used by tests execute the callback directly because the test
 * process is single-threaded.
 */
export interface UnitOfWork {
  run<T>(work: (repositories: Repositories) => Promise<T>): Promise<T>;
}
