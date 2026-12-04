import type { ClientType, DuplicateMatchReason } from '@taxdesk/shared';
import type { ProtectedIdentifier } from '../../crypto/identifier-protection.js';

export interface ClientRecord {
  readonly id: string;
  readonly clientCode: string;
  readonly type: ClientType;
  readonly legalName: string;
  readonly displayName: string;
  readonly normalizedName: string;
  readonly normalizedDisplayName: string;
  readonly cnic: ProtectedIdentifier | null;
  readonly ntn: ProtectedIdentifier | null;
  readonly identifierKeyVersion: number | null;
  readonly notes: string;
  readonly assignedManagerUserId: string | null;
  /** Group head (TD-207). Groups are one level deep: a head never has a parent. */
  readonly parentClientId: string | null;
  /** Sales tax registration (Epic 10) and when each flag was last turned on (UTC). */
  readonly salesTax: SalesTaxRegistrationState;
  readonly createdBy: string | null;
  /** Archive timestamp; `null` while the client is active. */
  readonly deletedAt: string | null;
  /** The day the firm took the client on (`YYYY-MM-DD`, firm timezone) and remarks (TD-209). */
  readonly onboardedOn: string;
  readonly onboardingRemarks: string;
  /**
   * The day the firm stopped managing the client and why (TD-209). Set only
   * while archived, and absent for clients archived before the feature.
   */
  readonly closedOn: string | null;
  readonly closingRemarks: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

export interface ClientContactRecord {
  readonly id: string;
  readonly clientId: string;
  readonly position: number;
  readonly name: string;
  readonly relationship: string | null;
  readonly email: string | null;
  readonly emailNormalized: string | null;
  readonly phone: string | null;
  readonly phoneNormalized: string | null;
  readonly isPrimary: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

/**
 * One AOP membership (TD-208): an individual client linked to an AOP client,
 * with an optional profit share in basis points.
 */
export interface AopMemberRecord {
  readonly aopClientId: string;
  readonly memberClientId: string;
  readonly shareBasisPoints: number | null;
  readonly createdAt: string;
}

/** The editable fields written by an update; `version` and `updatedAt` are set by the repository. */
export interface ClientChanges {
  readonly legalName: string;
  readonly displayName: string;
  readonly normalizedName: string;
  readonly normalizedDisplayName: string;
  readonly cnic: ProtectedIdentifier | null;
  readonly ntn: ProtectedIdentifier | null;
  readonly identifierKeyVersion: number | null;
  readonly notes: string;
  readonly onboardedOn: string;
  readonly onboardingRemarks: string;
  readonly assignedManagerUserId: string | null;
  readonly parentClientId: string | null;
  readonly salesTax: SalesTaxRegistrationState;
}

/**
 * A client's sales tax registration (Epic 10). `*Since` is the time the flag
 * was last turned on, `null` while it is off; the monthly job opens the first
 * case for the month the flag was turned on.
 */
export interface SalesTaxRegistrationState {
  readonly gstSince: string | null;
  readonly pstSince: string | null;
}

/** Pre-normalized search terms. Each non-null term is OR-ed with the others. */
export interface ClientSearchTerms {
  /** Upper-cased raw term matched against the client code. */
  readonly code: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  /** Blind indexes the term would have as a CNIC and/or NTN (exact match). */
  readonly identifierIndexes: readonly string[];
}

export interface ClientListCursor {
  readonly sortKey: string;
  readonly id: string;
}

export interface ClientListFilter {
  readonly search: ClientSearchTerms | null;
  readonly type: ClientType | null;
  /** A manager user ID, `unassigned`, or `null` for any. */
  readonly manager: string | null;
  readonly state: 'active' | 'archived' | 'all';
  /** When set, only clients assigned to this user are returned (assignment rule). */
  readonly restrictToManagerUserId: string | null;
  /** A group head's ID: the head and its members (TD-207). */
  readonly groupClientId: string | null;
  /**
   * `heads`: clients with a member visible under `restrictToManagerUserId`;
   * `eligible_parents`: clients without a parent.
   */
  readonly grouping: 'heads' | 'eligible_parents' | null;
  /** Only clients registered for GST or PST (Epic 10). Absent means any. */
  readonly registration?: 'gst' | 'pst' | null;
  readonly limit: number;
  readonly after: ClientListCursor | null;
}

export interface ClientListPage {
  readonly clients: readonly ClientRecord[];
  readonly hasMore: boolean;
}

export interface DuplicateCandidateQuery {
  readonly cnicIndex: string | null;
  readonly ntnIndex: string | null;
  readonly emails: readonly string[];
  readonly phones: readonly string[];
  readonly normalizedName: string;
  readonly excludeClientId: string | null;
}

export interface DuplicateCandidate {
  readonly client: ClientRecord;
  readonly reasons: readonly DuplicateMatchReason[];
}

/** Sort key shared by both repository implementations. */
export function clientSortKey(displayName: string): string {
  return displayName.toLowerCase();
}
