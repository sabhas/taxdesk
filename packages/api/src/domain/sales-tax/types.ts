import type { SalesTaxJobDetail, SalesTaxJobStatus, SalesTaxJobTrigger } from '@taxdesk/shared';

/** The registration-to-service mapping (Epic 10, TD-1005); one row per deployment. */
export interface SalesTaxSettingsRecord {
  readonly gstServiceTypeId: string | null;
  readonly pstServiceTypeId: string | null;
  readonly updatedBy: string | null;
  readonly updatedAt: string;
  readonly version: number;
}

/** One finished run of the monthly job (TD-1007). Runs are append-only. */
export interface SalesTaxJobRunRecord {
  readonly id: string;
  readonly trigger: SalesTaxJobTrigger;
  /** `YYYY-MM`. */
  readonly taxPeriod: string;
  readonly status: SalesTaxJobStatus;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly createdCount: number;
  readonly skippedCount: number;
  readonly failedCount: number;
  readonly details: readonly SalesTaxJobDetail[];
  readonly requestedBy: string | null;
  readonly requestId: string;
}
