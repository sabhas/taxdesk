import { z } from 'zod';
import { UuidSchema } from './id.js';

export const AuditActionSchema = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/);

export const AuditMetadataValueSchema = z.union([
  z.string().max(500),
  z.number(),
  z.boolean(),
  z.null(),
]);

export type AuditMetadataValue = z.infer<typeof AuditMetadataValueSchema>;

/**
 * An append-only audit event. Metadata is a shallow map of non-secret scalar
 * values; repositories reject nested structures and services never place
 * passwords, tokens, MFA secrets, or document contents in it.
 */
export const AuditEventSchema = z
  .object({
    id: UuidSchema,
    occurredAt: z.iso.datetime(),
    actorUserId: UuidSchema.nullable(),
    action: AuditActionSchema,
    entityType: z.string().min(1).max(80),
    entityId: UuidSchema.nullable(),
    requestId: z.string().min(1).max(128),
    metadata: z.record(z.string(), AuditMetadataValueSchema),
  })
  .strict();

export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const AuditEventListSchema = z
  .object({
    events: z.array(AuditEventSchema),
    nextCursor: z.string().min(1).max(128).nullable(),
  })
  .strict();

export type AuditEventList = z.infer<typeof AuditEventListSchema>;

export const AUDIT_ACTIONS = {
  firmBootstrapped: 'firm.bootstrapped',
  firmSettingsUpdated: 'firm.settings_updated',
  firmLogoUpdated: 'firm.logo_updated',
  firmLogoRemoved: 'firm.logo_removed',
  userInvited: 'user.invited',
  userActivated: 'user.activated',
  userDeactivated: 'user.deactivated',
  userReactivated: 'user.reactivated',
  userRolesChanged: 'user.roles_changed',
  userPasswordResetLinkIssued: 'user.password_reset_link_issued',
  userPasswordResetCompleted: 'user.password_reset_completed',
  userMfaEnabled: 'user.mfa_enabled',
  userMfaDisabled: 'user.mfa_disabled',
  userRecoveryCodesRegenerated: 'user.recovery_codes_regenerated',
  loginSucceeded: 'auth.login_succeeded',
  loginFailed: 'auth.login_failed',
  mfaChallengeFailed: 'auth.mfa_challenge_failed',
  sessionCreated: 'session.created',
  sessionRevoked: 'session.revoked',
  sessionsRevoked: 'session.sessions_revoked',
  recoveryPasswordReset: 'user.recovery_password_reset',
  recoveryMfaDisabled: 'user.recovery_mfa_disabled',
  recoveryReactivated: 'user.recovery_reactivated',
  clientCreated: 'client.created',
  clientUpdated: 'client.updated',
  clientArchived: 'client.archived',
  clientRestored: 'client.restored',
  clientDuplicateOverride: 'client.duplicate_override',
  clientGroupChanged: 'client.group_changed',
  clientAopMembersChanged: 'client.aop_members_changed',
  serviceTypeCreated: 'service_type.created',
  serviceTypeUpdated: 'service_type.updated',
  serviceTypeArchived: 'service_type.archived',
  serviceTypeRestored: 'service_type.restored',
  serviceCategoryCreated: 'service_category.created',
  serviceCategoryUpdated: 'service_category.updated',
  serviceCategoryArchived: 'service_category.archived',
  serviceCategoryRestored: 'service_category.restored',
  workflowTemplateCreated: 'workflow_template.created',
  workflowTemplateUpdated: 'workflow_template.updated',
  workflowDraftCreated: 'workflow_template.draft_created',
  workflowDraftUpdated: 'workflow_template.draft_updated',
  workflowVersionPublished: 'workflow_template.version_published',
  caseCreated: 'case.created',
  caseUpdated: 'case.updated',
  caseStatusChanged: 'case.status_changed',
  caseArchived: 'case.archived',
  caseDuplicateOverride: 'case.duplicate_override',
  caseChecklistCompleted: 'case.checklist_completed',
  caseChecklistReopened: 'case.checklist_reopened',
  caseChecklistVerified: 'case.checklist_verified',
  caseChecklistRejected: 'case.checklist_rejected',
  storageConnectionStarted: 'storage.connection_started',
  storageConnected: 'storage.connected',
  storageReconnected: 'storage.reconnected',
  storageConnectionFailed: 'storage.connection_failed',
  storageDisconnected: 'storage.disconnected',
  storageHealthChanged: 'storage.health_changed',
  storageReconciliationRun: 'storage.reconciliation_run',
  documentUploaded: 'document.uploaded',
  documentUploadCancelled: 'document.upload_cancelled',
  documentOpened: 'document.opened',
  documentUpdated: 'document.updated',
  documentVerified: 'document.verified',
  documentRejected: 'document.rejected',
  documentReviewReset: 'document.review_reset',
  documentDeleted: 'document.deleted',
  documentRestored: 'document.restored',
  documentMissing: 'document.missing',
  documentRecovered: 'document.recovered',
  documentMoved: 'document.moved',
  invoiceDrafted: 'billing.invoice_drafted',
  invoiceUpdated: 'billing.invoice_updated',
  invoiceFinalized: 'billing.invoice_finalized',
  invoiceVoided: 'billing.invoice_voided',
  invoicePdfGenerated: 'billing.invoice_pdf_generated',
  invoicePdfFailed: 'billing.invoice_pdf_failed',
  invoicePdfDownloaded: 'billing.invoice_pdf_downloaded',
  invoiceShared: 'billing.invoice_shared',
  paymentRecorded: 'billing.payment_recorded',
  paymentReversed: 'billing.payment_reversed',
  receiptPdfGenerated: 'billing.receipt_pdf_generated',
  receiptPdfFailed: 'billing.receipt_pdf_failed',
  receiptPdfDownloaded: 'billing.receipt_pdf_downloaded',
  reportExported: 'report.exported',
  bookkeepingCategoryCreated: 'bookkeeping.category.created',
  bookkeepingCategoryRenamed: 'bookkeeping.category.renamed',
  bookkeepingCategoryArchived: 'bookkeeping.category.archived',
  bookkeepingCategoryRestored: 'bookkeeping.category.restored',
  bookkeepingEntryDrafted: 'bookkeeping.entry.drafted',
  bookkeepingEntryDraftUpdated: 'bookkeeping.entry.draft_updated',
  bookkeepingEntryDraftDeleted: 'bookkeeping.entry.draft_deleted',
  bookkeepingEntryPosted: 'bookkeeping.entry.posted',
  bookkeepingEntryReversed: 'bookkeeping.entry.reversed',
  bookkeepingReceiptAdded: 'bookkeeping.receipt.added',
  bookkeepingReceiptDownloaded: 'bookkeeping.receipt.downloaded',
  bookkeepingPeriodLocked: 'bookkeeping.period.locked',
  bookkeepingFiscalYearChanged: 'bookkeeping.period.fiscal_year_changed',
  bookkeepingReportExported: 'bookkeeping.report.exported',
  importValidated: 'import.validated',
  importRevalidated: 'import.revalidated',
  importRowDecided: 'import.row_decided',
  importDiscarded: 'import.discarded',
  importCommitStarted: 'import.commit_started',
  importCommitted: 'import.committed',
  importExceptionsExported: 'import.exceptions_exported',
  salesTaxMappingUpdated: 'sales_tax.mapping_updated',
  salesTaxJobRunRequested: 'sales_tax_job.run_requested',
  salesTaxJobRunCompleted: 'sales_tax_job.run_completed',
  salesTaxJobRunFailed: 'sales_tax_job.run_failed',
} as const;
