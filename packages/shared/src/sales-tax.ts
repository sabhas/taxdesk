import { z } from 'zod';
import { UuidV7Schema } from './id.js';
import { FilingFrequencySchema, TaxPeriodSchema } from './tax-period.js';

/**
 * Sales tax registration and monthly return cases (Epic 10, ADR 0016).
 *
 * A client registered for GST gets a case for the service mapped to `gst`
 * (seeded: Sales Tax - STR Original) every month; a client registered for PST
 * gets one for the service mapped to `pst` (seeded: Sales Tax on Services -
 * PSTR). The monthly job opens the case for the previous month.
 */

export const SALES_TAX_REGISTRATIONS = ['gst', 'pst'] as const;
export const SalesTaxRegistrationSchema = z.enum(SALES_TAX_REGISTRATIONS);
export type SalesTaxRegistration = z.infer<typeof SalesTaxRegistrationSchema>;

export const SALES_TAX_REGISTRATION_LABELS: Readonly<Record<SalesTaxRegistration, string>> = {
  gst: 'GST',
  pst: 'PST',
};

/** The category each registration belongs to, for help text. */
export const SALES_TAX_REGISTRATION_CATEGORIES: Readonly<Record<SalesTaxRegistration, string>> = {
  gst: 'Sales Tax',
  pst: 'Sales Tax on Services',
};

/** Hours without a successful run before the firm settings page warns. */
export const SALES_TAX_JOB_STALE_HOURS = 48;

/** Runs listed on the firm settings page, newest first. */
export const SALES_TAX_JOB_RUNS_LISTED = 10;

// ---------------------------------------------------------------------------
// Registration-to-service mapping
// ---------------------------------------------------------------------------

export const SalesTaxMappedServiceSchema = z
  .object({
    id: UuidV7Schema,
    name: z.string().min(1).max(120),
    filingFrequency: FilingFrequencySchema,
    state: z.enum(['active', 'archived']),
  })
  .strict();

export type SalesTaxMappedService = z.infer<typeof SalesTaxMappedServiceSchema>;

export const SalesTaxMappingEntrySchema = z
  .object({
    registration: SalesTaxRegistrationSchema,
    /** `null` when no service is chosen: the job opens nothing for this registration. */
    service: SalesTaxMappedServiceSchema.nullable(),
    /** Why the job will skip this registration, or `null` when it is ready. */
    warning: z.string().max(300).nullable(),
  })
  .strict();

export type SalesTaxMappingEntry = z.infer<typeof SalesTaxMappingEntrySchema>;

export const SalesTaxMappingSchema = z
  .object({
    entries: z.array(SalesTaxMappingEntrySchema),
    updatedAt: z.iso.datetime(),
    version: z.number().int().positive(),
  })
  .strict();

export type SalesTaxMapping = z.infer<typeof SalesTaxMappingSchema>;

/** Full replacement, guarded by `If-Match`. Only active monthly services are accepted. */
export const SalesTaxMappingUpdateSchema = z
  .object({
    gstServiceTypeId: UuidV7Schema.nullable(),
    pstServiceTypeId: UuidV7Schema.nullable(),
  })
  .strict();

export type SalesTaxMappingUpdate = z.infer<typeof SalesTaxMappingUpdateSchema>;

// ---------------------------------------------------------------------------
// Monthly job runs
// ---------------------------------------------------------------------------

export const SALES_TAX_JOB_TRIGGERS = ['schedule', 'manual'] as const;
export const SalesTaxJobTriggerSchema = z.enum(SALES_TAX_JOB_TRIGGERS);
export type SalesTaxJobTrigger = z.infer<typeof SalesTaxJobTriggerSchema>;

/** `succeeded`: every client was handled; `failed`: at least one client or the run itself failed. */
export const SALES_TAX_JOB_STATUSES = ['succeeded', 'failed'] as const;
export const SalesTaxJobStatusSchema = z.enum(SALES_TAX_JOB_STATUSES);
export type SalesTaxJobStatus = z.infer<typeof SalesTaxJobStatusSchema>;

/**
 * - `created`: a case was opened;
 * - `case_exists`: the client already has a case for the service and period
 *   (counted, not listed: after the first run of a month this is every client);
 * - `service_not_configured`, `service_archived`, `service_not_monthly`: the
 *   registration's service cannot open cases, so every client was skipped;
 * - `client_archived`: the client is registered but archived, so it was skipped;
 * - `client_failed`: opening this client's case failed; the run carried on;
 * - `run_failed`: the run stopped before it handled every client.
 */
export const SALES_TAX_JOB_OUTCOMES = [
  'created',
  'case_exists',
  'service_not_configured',
  'service_archived',
  'service_not_monthly',
  'client_archived',
  'client_failed',
  'run_failed',
] as const;
export const SalesTaxJobOutcomeSchema = z.enum(SALES_TAX_JOB_OUTCOMES);
export type SalesTaxJobOutcome = z.infer<typeof SalesTaxJobOutcomeSchema>;

export const SALES_TAX_JOB_OUTCOME_LABELS: Readonly<Record<SalesTaxJobOutcome, string>> = {
  created: 'Case opened',
  case_exists: 'Case already exists',
  service_not_configured: 'No service chosen for this registration',
  service_archived: 'The chosen service is archived',
  service_not_monthly: 'The chosen service is not monthly',
  client_archived: 'Client is archived',
  client_failed: 'Could not open the case',
  run_failed: 'The run stopped early',
};

/** One listed outcome. Identifiers only: no client names or tax identifiers. */
export const SalesTaxJobDetailSchema = z
  .object({
    registration: SalesTaxRegistrationSchema.nullable(),
    outcome: SalesTaxJobOutcomeSchema,
    clientId: UuidV7Schema.nullable(),
    clientCode: z.string().max(20).nullable(),
    caseId: UuidV7Schema.nullable(),
    caseCode: z.string().max(20).nullable(),
  })
  .strict();

export type SalesTaxJobDetail = z.infer<typeof SalesTaxJobDetailSchema>;

export const SalesTaxJobRunSchema = z
  .object({
    id: UuidV7Schema,
    trigger: SalesTaxJobTriggerSchema,
    period: TaxPeriodSchema,
    status: SalesTaxJobStatusSchema,
    startedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime(),
    createdCount: z.number().int().min(0),
    skippedCount: z.number().int().min(0),
    failedCount: z.number().int().min(0),
    details: z.array(SalesTaxJobDetailSchema),
    /** The administrator who pressed "Run now"; `null` for a scheduled run. */
    requestedBy: z
      .object({ id: UuidV7Schema, displayName: z.string().min(1).max(120) })
      .strict()
      .nullable(),
  })
  .strict();

export type SalesTaxJobRun = z.infer<typeof SalesTaxJobRunSchema>;

export const SalesTaxJobStatusResponseSchema = z
  .object({
    /** Newest first, at most `SALES_TAX_JOB_RUNS_LISTED`. */
    runs: z.array(SalesTaxJobRunSchema),
    lastSucceededAt: z.iso.datetime().nullable(),
    /** True when no run has succeeded within `SALES_TAX_JOB_STALE_HOURS`. */
    stale: z.boolean(),
  })
  .strict();

export type SalesTaxJobStatusResponse = z.infer<typeof SalesTaxJobStatusResponseSchema>;

/** "Run now" takes no options; the job always handles the current period. */
export const SalesTaxJobRunRequestSchema = z.object({}).strict();
