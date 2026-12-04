import type {
  DuplicateCasePolicy,
  FilingFrequency,
  WorkflowDefinition,
  WorkflowVersionState,
} from '@taxdesk/shared';

export interface ServiceTypeRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly defaultFeeMinor: number;
  readonly defaultDeadlineOffsetDays: number;
  readonly duplicateCasePolicy: DuplicateCasePolicy;
  readonly categoryId: string;
  readonly workflowTemplateId: string;
  /** `monthly` services' cases carry a tax period (Epic 10). */
  readonly filingFrequency: FilingFrequency;
  /** Due day of the month after the period; set exactly for monthly services. */
  readonly monthlyDueDay: number | null;
  readonly createdBy: string | null;
  /** Archive timestamp; `null` while the service is active. */
  readonly deletedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

export interface ServiceTypeChanges {
  readonly name: string;
  readonly description: string;
  readonly defaultFeeMinor: number;
  readonly defaultDeadlineOffsetDays: number;
  readonly duplicateCasePolicy: DuplicateCasePolicy;
  readonly categoryId: string;
  readonly workflowTemplateId: string;
  readonly filingFrequency: FilingFrequency;
  readonly monthlyDueDay: number | null;
}

export interface ServiceCategoryRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly sortOrder: number;
  readonly createdBy: string | null;
  /** Archive timestamp; `null` while the category is active. */
  readonly deletedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

export interface ServiceCategoryChanges {
  readonly name: string;
  readonly description: string;
  readonly sortOrder: number;
}

export interface WorkflowTemplateRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

export interface WorkflowVersionRecord {
  readonly id: string;
  readonly templateId: string;
  readonly versionNumber: number;
  readonly state: WorkflowVersionState;
  readonly definition: WorkflowDefinition;
  readonly publishedAt: string | null;
  readonly publishedBy: string | null;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}
