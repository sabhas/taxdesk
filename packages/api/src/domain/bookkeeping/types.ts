import type {
  EntryKind,
  EntryStatus,
  PaymentMethod,
  ReceiptContentType,
  StorageProviderType,
} from '@taxdesk/shared';

export interface CategoryRecord {
  readonly id: string;
  readonly kind: EntryKind;
  readonly name: string;
  readonly archivedAt: string | null;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

/** What a draft or a new entry stores. */
export interface EntryWrite {
  readonly id: string;
  readonly kind: EntryKind;
  readonly status: EntryStatus;
  /** Calendar date, `YYYY-MM-DD`. */
  readonly entryDate: string;
  readonly categoryId: string;
  readonly counterparty: string;
  readonly method: PaymentMethod;
  readonly amountMinor: number;
  readonly description: string;
  readonly clientId: string | null;
  readonly caseId: string | null;
  readonly reimbursable: boolean;
  readonly reversesEntryId: string | null;
  readonly reversalReason: string | null;
  readonly createdBy: string;
  readonly postedAt: string | null;
  readonly postedBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

/** A stored entry with its read-only join fields. */
export interface EntryRecord extends EntryWrite {
  readonly categoryName: string;
  readonly clientCode: string | null;
  readonly clientDisplayName: string | null;
  readonly caseCode: string | null;
  /** The reversal that corrected this entry, when there is one. */
  readonly reversedByEntryId: string | null;
  readonly receiptCount: number;
}

export interface DraftChanges {
  readonly entryDate: string;
  readonly categoryId: string;
  readonly counterparty: string;
  readonly method: PaymentMethod;
  readonly amountMinor: number;
  readonly description: string;
  readonly clientId: string | null;
  readonly caseId: string | null;
  readonly reimbursable: boolean;
}

export interface EntryListFilter {
  readonly kind: EntryKind | null;
  readonly status: EntryStatus | null;
  readonly categoryId: string | null;
  readonly from: string | null;
  readonly to: string | null;
  readonly after: { readonly entryDate: string; readonly id: string } | null;
  readonly limit: number;
}

export interface EntryPage {
  readonly entries: EntryRecord[];
  readonly hasMore: boolean;
}

export interface EntryTotalRow {
  /** `YYYY-MM` of the entry date. */
  readonly month: string;
  readonly kind: EntryKind;
  readonly categoryId: string;
  readonly categoryName: string;
  /** Posted entries add; reversals subtract. */
  readonly amountMinor: number;
}

export interface UnbilledReimbursableRow {
  readonly entryId: string;
  readonly entryDate: string;
  readonly counterparty: string;
  readonly categoryName: string;
  readonly amountMinor: number;
  readonly clientId: string;
  readonly clientCode: string;
  readonly clientDisplayName: string;
  readonly caseId: string | null;
  readonly caseCode: string | null;
}

export interface ReceiptRecord {
  readonly id: string;
  readonly entryId: string;
  readonly providerType: StorageProviderType;
  readonly externalItemId: string;
  readonly externalDriveId: string | null;
  readonly fileName: string;
  readonly contentType: ReceiptContentType;
  readonly sizeBytes: number;
  readonly uploadedBy: string;
  readonly createdAt: string;
}

export interface SettingsRecord {
  readonly fiscalYearStartMonth: number;
  readonly lockedThrough: string | null;
  readonly updatedAt: string;
  readonly version: number;
}
