import { z } from 'zod';
import { UuidSchema, UuidV7Schema } from './id.js';

/**
 * Client master-record contracts (Epic 2). Every rule here runs in the browser
 * for field-level feedback and again on the server, which is authoritative.
 *
 * National identifiers (CNIC, NTN) are accepted in requests only. Responses
 * carry a masked form; the API never returns an unmasked identifier.
 */

/**
 * Client types (ADR 0014): an individual, an association of persons (AOP,
 * such as a partnership firm), or a company.
 */
export const CLIENT_TYPES = ['individual', 'aop', 'company'] as const;
export const ClientTypeSchema = z.enum(CLIENT_TYPES);
export type ClientType = z.infer<typeof ClientTypeSchema>;

export const CLIENT_STATES = ['active', 'archived'] as const;
export const ClientStateSchema = z.enum(CLIENT_STATES);
export type ClientState = z.infer<typeof ClientStateSchema>;

export const CLIENT_CODE_PATTERN = /^CL-\d{5,}$/u;
export const ClientCodeSchema = z.string().regex(CLIENT_CODE_PATTERN);

/** Server-side client code format: `CL-00042`. Codes are never reused. */
export function formatClientCode(sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new Error('A client code sequence must be a positive integer.');
  }
  return `CL-${String(sequence).padStart(5, '0')}`;
}

export const CLIENT_LIMITS = {
  nameMax: 200,
  notesMax: 4000,
  contactsMax: 10,
  contactNameMax: 120,
  relationshipMax: 80,
  emailMax: 254,
  phoneMax: 32,
  overrideReasonMin: 10,
  overrideReasonMax: 500,
  searchMax: 100,
  /** Linked individual members per AOP (TD-208). */
  aopMembersMax: 50,
  /** Free-text remarks recorded when onboarding, closing, or reopening a client (TD-209). */
  onboardingRemarksMax: 1000,
  closingRemarksMin: 5,
  /** Closing and reopening remarks are copied into the audit event, whose values stop at 500. */
  closingRemarksMax: 500,
} as const;

/**
 * A calendar date, `YYYY-MM-DD`, with no time or zone (TD-209). Onboarding and
 * closing dates are days in the firm's timezone, not instants.
 */
export const ClientDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a date in YYYY-MM-DD form.')
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
  }, 'Enter a real calendar date.');

export const OnboardingRemarksSchema = z
  .string()
  .max(
    CLIENT_LIMITS.onboardingRemarksMax,
    `Use at most ${String(CLIENT_LIMITS.onboardingRemarksMax)} characters.`,
  );

const RemarksSchema = (label: string) =>
  z
    .string()
    .trim()
    .min(
      CLIENT_LIMITS.closingRemarksMin,
      `Enter ${label} of at least ${String(CLIENT_LIMITS.closingRemarksMin)} characters.`,
    )
    .max(
      CLIENT_LIMITS.closingRemarksMax,
      `Use at most ${String(CLIENT_LIMITS.closingRemarksMax)} characters.`,
    );

/**
 * Closing a client (TD-209): the date the firm stopped managing it and why.
 * The server also checks that the date is not in the future (firm timezone)
 * and not before the client's onboarding date.
 */
export const ClientCloseRequestSchema = z
  .object({
    closedOn: ClientDateSchema,
    closingRemarks: RemarksSchema('closing remarks'),
  })
  .strict();

export type ClientCloseRequest = z.infer<typeof ClientCloseRequestSchema>;

/** Reopening a closed client (TD-209) needs a short remark. */
export const ClientReopenRequestSchema = z
  .object({
    remarks: RemarksSchema('a reopening remark'),
  })
  .strict();

export type ClientReopenRequest = z.infer<typeof ClientReopenRequestSchema>;

// ---------------------------------------------------------------------------
// AOP member shares (TD-208)
// ---------------------------------------------------------------------------

/** A profit share is stored in basis points: 10000 is 100%, 3333 is 33.33%. */
export const AOP_SHARE_BASIS_POINTS_TOTAL = 10_000;

export const AopShareBasisPointsSchema = z
  .number()
  .int('Use at most two decimal places.')
  .min(1, 'Enter a share above 0%.')
  .max(AOP_SHARE_BASIS_POINTS_TOTAL, 'Enter a share of at most 100%.');

/**
 * Parses a percentage typed by staff (`33.33`, `50`, `12.5%`) into basis
 * points. Returns `null` when the text is not a percentage with at most two
 * decimal places; range checks are left to `AopShareBasisPointsSchema`.
 */
export function parseSharePercent(value: string): number | null {
  const match = /^(\d{1,3})(?:\.(\d{1,2}))?\s*%?$/u.exec(value.trim());
  if (match === null) {
    return null;
  }
  const whole = Number(match[1]);
  const fraction = Number((match[2] ?? '').padEnd(2, '0'));
  return whole * 100 + fraction;
}

/** Formats basis points as a percentage: 3333 → `33.33%`, 5000 → `50%`. */
export function formatSharePercent(basisPoints: number): string {
  const whole = Math.trunc(basisPoints / 100);
  const fraction = basisPoints % 100;
  return fraction === 0
    ? `${String(whole)}%`
    : `${String(whole)}.${String(fraction).padStart(2, '0').replace(/0$/u, '')}%`;
}

/**
 * Whether entered shares need a warning: at least one share is entered and
 * the shares do not total 100%. Shares are optional, so a list without any
 * share never warns. The warning never blocks a save (ADR 0014).
 */
export function aopSharesNeedWarning(shares: readonly (number | null | undefined)[]): {
  readonly warn: boolean;
  readonly totalBasisPoints: number;
} {
  const entered = shares.filter((share): share is number => typeof share === 'number');
  const totalBasisPoints = entered.reduce((sum, share) => sum + share, 0);
  return {
    warn: entered.length > 0 && totalBasisPoints !== AOP_SHARE_BASIS_POINTS_TOTAL,
    totalBasisPoints,
  };
}

// ---------------------------------------------------------------------------
// Identifier normalization
// ---------------------------------------------------------------------------

function digitsOnly(value: string): string {
  return value.replace(/\D/gu, '');
}

/**
 * CNIC: 13 digits, written `12345-1234567-1` or without separators. Returns
 * the 13 digits, or `null` when the value is not a CNIC.
 */
export function normalizeCnic(value: string): string | null {
  const trimmed = value.trim();
  if (!/^\d{5}-?\d{7}-?\d$/u.test(trimmed)) {
    return null;
  }
  return digitsOnly(trimmed);
}

/**
 * NTN: FBR's 7-digit number with an optional check digit (`1234567-8`), or a
 * 13-digit CNIC-based NTN issued to individuals. Returns the digits, or `null`
 * when the value is not an NTN.
 */
export function normalizeNtn(value: string): string | null {
  const trimmed = value.trim();
  if (/^\d{7}(?:-?\d)?$/u.test(trimmed)) {
    return digitsOnly(trimmed);
  }
  return normalizeCnic(trimmed);
}

export function formatCnic(digits: string): string {
  return `${digits.slice(0, 5)}-${digits.slice(5, 12)}-${digits.slice(12)}`;
}

export function formatNtn(digits: string): string {
  if (digits.length === 8) {
    return `${digits.slice(0, 7)}-${digits.slice(7)}`;
  }
  if (digits.length === 13) {
    return formatCnic(digits);
  }
  return digits;
}

/**
 * Masks a formatted identifier, keeping only the last four digits and the
 * separators: `35202-1234567-1` → `•••••-••••567-1`.
 */
export function maskIdentifier(formatted: string, visibleDigits = 4): string {
  const total = digitsOnly(formatted).length;
  let seen = 0;
  let masked = '';
  for (const character of formatted) {
    if (/\d/u.test(character)) {
      seen += 1;
      masked += seen > total - visibleDigits ? character : '•';
    } else {
      masked += character;
    }
  }
  return masked;
}

export const MaskedIdentifierSchema = z.string().regex(/^[•\d-]{7,15}$/u);

// ---------------------------------------------------------------------------
// Name, email, and phone normalization (search and duplicate detection)
// ---------------------------------------------------------------------------

/**
 * Words that do not distinguish one client from another: legal-form suffixes,
 * honorifics, and connectives. "ABC Traders (Pvt.) Ltd." and "abc traders"
 * normalize to the same value.
 */
const NAME_NOISE_WORDS = new Set([
  'the',
  'and',
  'pvt',
  'private',
  'ltd',
  'limited',
  'llc',
  'llp',
  'inc',
  'co',
  'company',
  'corp',
  'corporation',
  'smc',
  'ms',
  'mr',
  'mrs',
  'miss',
  'dr',
]);

/**
 * Normalized client name used for search and for "high-confidence" duplicate
 * warnings: diacritics removed, lowercase, punctuation dropped, legal-form
 * suffixes and honorifics removed, whitespace collapsed.
 */
export function normalizeClientName(value: string): string {
  const base = value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&/gu, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  const words = base.split(/\s+/u).filter((word) => word.length > 0);
  const meaningful = words.filter((word) => !NAME_NOISE_WORDS.has(word));
  return (meaningful.length > 0 ? meaningful : words).join(' ');
}

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Phone numbers are compared as digits in international form. A national
 * Pakistani number (`0300 1234567`) and its international forms
 * (`+92 300 1234567`, `0092…`) normalize to the same `923001234567`.
 */
export function normalizePhone(value: string): string {
  let digits = digitsOnly(value);
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (digits.startsWith('0')) {
    digits = `92${digits.slice(1)}`;
  }
  return digits;
}

// ---------------------------------------------------------------------------
// Request contracts
// ---------------------------------------------------------------------------

const NameSchema = z
  .string()
  .trim()
  .min(1, 'Enter a name.')
  .max(CLIENT_LIMITS.nameMax, `Use at most ${String(CLIENT_LIMITS.nameMax)} characters.`);

const OptionalDisplayNameSchema = z
  .string()
  .trim()
  .max(CLIENT_LIMITS.nameMax, `Use at most ${String(CLIENT_LIMITS.nameMax)} characters.`)
  .optional();

export const CnicInputSchema = z
  .string()
  .trim()
  .refine((value) => normalizeCnic(value) !== null, 'Enter a 13-digit CNIC, e.g. 12345-1234567-1.');

export const NtnInputSchema = z
  .string()
  .trim()
  .refine(
    (value) => normalizeNtn(value) !== null,
    'Enter a 7-digit NTN with an optional check digit (1234567-8) or a 13-digit CNIC-based NTN.',
  );

const NotesSchema = z
  .string()
  .max(CLIENT_LIMITS.notesMax, `Use at most ${String(CLIENT_LIMITS.notesMax)} characters.`);

export const ContactEmailSchema = z
  .string()
  .trim()
  .max(CLIENT_LIMITS.emailMax)
  .pipe(z.email('Enter a valid email address.'));

export const ContactPhoneSchema = z
  .string()
  .trim()
  .max(CLIENT_LIMITS.phoneMax, 'Enter a shorter phone number.')
  .regex(/^\+?[\d\s()-]+$/u, 'Use digits, spaces, brackets, hyphens, and an optional leading +.')
  .refine((value) => {
    const digits = digitsOnly(value).length;
    return digits >= 7 && digits <= 15;
  }, 'Enter a phone number with 7 to 15 digits.');

/** Empty optional inputs from forms are sent as absent, never as "". */
export const ClientContactInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Enter the contact name.')
      .max(CLIENT_LIMITS.contactNameMax, 'Use a shorter contact name.'),
    relationship: z
      .string()
      .trim()
      .max(CLIENT_LIMITS.relationshipMax, 'Use a shorter description.')
      .optional(),
    email: ContactEmailSchema.optional(),
    phone: ContactPhoneSchema.optional(),
    isPrimary: z.boolean(),
  })
  .strict()
  .refine((contact) => contact.email !== undefined || contact.phone !== undefined, {
    message: 'Enter an email address or a phone number.',
    path: ['email'],
  });

export type ClientContactInput = z.infer<typeof ClientContactInputSchema>;

const ContactsSchema = z
  .array(ClientContactInputSchema)
  .max(
    CLIENT_LIMITS.contactsMax,
    `Add at most ${String(CLIENT_LIMITS.contactsMax)} contacts per client.`,
  )
  .refine((contacts) => contacts.filter((contact) => contact.isPrimary).length <= 1, {
    message: 'Mark at most one contact as primary.',
  });

export const DuplicateOverrideReasonSchema = z
  .string()
  .trim()
  .min(
    CLIENT_LIMITS.overrideReasonMin,
    `Explain the override in at least ${String(CLIENT_LIMITS.overrideReasonMin)} characters.`,
  )
  .max(CLIENT_LIMITS.overrideReasonMax, 'Use a shorter reason.');

const sharedCreateFields = {
  legalName: NameSchema,
  displayName: OptionalDisplayNameSchema,
  contacts: ContactsSchema,
  notes: NotesSchema.optional(),
  /**
   * The day the firm took the client on (TD-209). Omitted means today in the
   * firm's timezone; it cannot be in the future.
   */
  onboardedOn: ClientDateSchema.optional(),
  onboardingRemarks: OnboardingRemarksSchema.optional(),
  assignedManagerUserId: UuidV7Schema.nullable(),
  /** Required to proceed past non-exact duplicate warnings (manager/admin only). */
  duplicateOverrideReason: DuplicateOverrideReasonSchema.optional(),
  /** The client's group head (TD-207). Omit or send `null` for no group. */
  parentClientId: UuidV7Schema.nullable().optional(),
  /** Registered for GST: a monthly Sales Tax return case is opened (Epic 10). Omitted means no. */
  registeredForGst: z.boolean().optional(),
  /** Registered for PST: a monthly Sales Tax on Services return case is opened (Epic 10). Omitted means no. */
  registeredForPst: z.boolean().optional(),
};

/**
 * Required fields by client type: an individual is identified by CNIC (NTN
 * optional); an AOP or a company by NTN, and never carries a CNIC.
 */
export const ClientCreateRequestSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('individual'),
      cnic: CnicInputSchema,
      ntn: NtnInputSchema.optional(),
      ...sharedCreateFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('aop'),
      ntn: NtnInputSchema,
      ...sharedCreateFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('company'),
      ntn: NtnInputSchema,
      ...sharedCreateFields,
    })
    .strict(),
]);

export type ClientCreateRequest = z.infer<typeof ClientCreateRequestSchema>;

const sharedUpdateFields = {
  legalName: NameSchema,
  displayName: OptionalDisplayNameSchema,
  contacts: ContactsSchema,
  notes: NotesSchema,
  /** Omit to keep the stored onboarding date or remarks (TD-209). */
  onboardedOn: ClientDateSchema.optional(),
  onboardingRemarks: OnboardingRemarksSchema.optional(),
  assignedManagerUserId: UuidV7Schema.nullable(),
  /**
   * The client's group head (TD-207): a client ID to set or change it, `null`
   * to clear it, or omitted to keep the stored link unchanged.
   */
  parentClientId: UuidV7Schema.nullable().optional(),
  /** Sales tax registration (Epic 10). Omit to keep the stored value. */
  registeredForGst: z.boolean().optional(),
  registeredForPst: z.boolean().optional(),
};

/** One linked member of an AOP: an individual client and an optional profit share. */
export const AopMemberInputSchema = z
  .object({
    clientId: UuidV7Schema,
    shareBasisPoints: AopShareBasisPointsSchema.nullable(),
  })
  .strict();

export type AopMemberInput = z.infer<typeof AopMemberInputSchema>;

export const AopMembersInputSchema = z
  .array(AopMemberInputSchema)
  .max(
    CLIENT_LIMITS.aopMembersMax,
    `Link at most ${String(CLIENT_LIMITS.aopMembersMax)} members to one AOP.`,
  )
  .refine((members) => new Set(members.map((member) => member.clientId)).size === members.length, {
    message: 'Each member can be listed only once.',
  });

/**
 * Full replacement of the editable fields, guarded by `If-Match`. The type
 * cannot change. Identifiers are write-only: omit one to keep the stored
 * value, send a new value to replace it, or (individual NTN only) send `null`
 * to remove it. The parent client link is kept when omitted.
 *
 * An AOP's `members` (TD-208) is the full member list: omit it to keep the
 * stored list. Sending it needs `clients.read_all` as well as
 * `clients.manage`, so a replacement never drops members the editor cannot see.
 */
export const ClientUpdateRequestSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('individual'),
      cnic: CnicInputSchema.optional(),
      ntn: NtnInputSchema.nullable().optional(),
      ...sharedUpdateFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('aop'),
      ntn: NtnInputSchema.optional(),
      members: AopMembersInputSchema.optional(),
      ...sharedUpdateFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('company'),
      ntn: NtnInputSchema.optional(),
      ...sharedUpdateFields,
    })
    .strict(),
]);

export type ClientUpdateRequest = z.infer<typeof ClientUpdateRequestSchema>;

/** Duplicate preview: the same shape as a create request, minus the override. */
export const ClientDuplicateCheckRequestSchema = ClientCreateRequestSchema;
export type ClientDuplicateCheckRequest = ClientCreateRequest;

// ---------------------------------------------------------------------------
// Response contracts
// ---------------------------------------------------------------------------

export const ClientContactSchema = z
  .object({
    id: UuidV7Schema,
    name: z.string().min(1).max(CLIENT_LIMITS.contactNameMax),
    relationship: z.string().max(CLIENT_LIMITS.relationshipMax).nullable(),
    email: z.string().max(CLIENT_LIMITS.emailMax).nullable(),
    phone: z.string().max(CLIENT_LIMITS.phoneMax).nullable(),
    isPrimary: z.boolean(),
  })
  .strict();

export type ClientContact = z.infer<typeof ClientContactSchema>;

export const ClientAssigneeSchema = z
  .object({
    id: UuidV7Schema,
    displayName: z.string().min(1).max(120),
  })
  .strict();

export type ClientAssignee = z.infer<typeof ClientAssigneeSchema>;

/**
 * A client named as a group head or member (TD-207). Only clients the
 * signed-in user can see are ever named; hidden ones are left out entirely.
 */
export const ClientGroupRefSchema = z
  .object({
    id: UuidV7Schema,
    clientCode: ClientCodeSchema,
    displayName: z.string().min(1).max(CLIENT_LIMITS.nameMax),
    state: ClientStateSchema,
  })
  .strict();

export type ClientGroupRef = z.infer<typeof ClientGroupRefSchema>;

/**
 * One side of an AOP membership (TD-208): the member on an AOP, or the AOP on
 * an individual, with the member's profit share. Only clients the signed-in
 * user can see are ever named.
 */
export const ClientAopLinkSchema = ClientGroupRefSchema.extend({
  shareBasisPoints: AopShareBasisPointsSchema.nullable(),
}).strict();

export type ClientAopLink = z.infer<typeof ClientAopLinkSchema>;

export const ClientSchema = z
  .object({
    id: UuidV7Schema,
    clientCode: ClientCodeSchema,
    type: ClientTypeSchema,
    legalName: z.string().min(1).max(CLIENT_LIMITS.nameMax),
    displayName: z.string().min(1).max(CLIENT_LIMITS.nameMax),
    cnicMasked: MaskedIdentifierSchema.nullable(),
    ntnMasked: MaskedIdentifierSchema.nullable(),
    contacts: z.array(ClientContactSchema),
    notes: z.string().max(CLIENT_LIMITS.notesMax),
    assignedManager: ClientAssigneeSchema.nullable(),
    /** The group head this client belongs to ("Part of"), when visible. */
    parentClient: ClientGroupRefSchema.nullable(),
    /** The group's members when this client is a group head; visible members only. */
    groupMembers: z.array(ClientGroupRefSchema),
    /** An AOP's linked individual members (TD-208); visible members only. */
    aopMembers: z.array(ClientAopLinkSchema),
    /** The AOPs an individual is a member of (TD-208); visible AOPs only. */
    aopMemberships: z.array(ClientAopLinkSchema),
    /** Sales tax registration (Epic 10): monthly return cases are opened for each. */
    registeredForGst: z.boolean(),
    registeredForPst: z.boolean(),
    /** The day the firm took the client on, and any remarks from onboarding (TD-209). */
    onboardedOn: ClientDateSchema,
    onboardingRemarks: z.string().max(CLIENT_LIMITS.onboardingRemarksMax),
    state: ClientStateSchema,
    archivedAt: z.iso.datetime().nullable(),
    /**
     * Set while the client is closed (archived) after TD-209. Clients archived
     * earlier stay closed with no date or remarks.
     */
    closedOn: ClientDateSchema.nullable(),
    closingRemarks: z.string().max(CLIENT_LIMITS.closingRemarksMax).nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    version: z.number().int().positive(),
  })
  .strict();

export type Client = z.infer<typeof ClientSchema>;

export const ClientListItemSchema = z
  .object({
    id: UuidV7Schema,
    clientCode: ClientCodeSchema,
    type: ClientTypeSchema,
    legalName: z.string().min(1).max(CLIENT_LIMITS.nameMax),
    displayName: z.string().min(1).max(CLIENT_LIMITS.nameMax),
    cnicMasked: MaskedIdentifierSchema.nullable(),
    ntnMasked: MaskedIdentifierSchema.nullable(),
    primaryContact: ClientContactSchema.nullable(),
    assignedManager: ClientAssigneeSchema.nullable(),
    /** The group head this client belongs to, when visible. */
    parentClient: ClientGroupRefSchema.nullable(),
    /** Number of visible group members when this client is a group head. */
    memberCount: z.number().int().min(0),
    registeredForGst: z.boolean(),
    registeredForPst: z.boolean(),
    onboardedOn: ClientDateSchema,
    state: ClientStateSchema,
    closedOn: ClientDateSchema.nullable(),
    updatedAt: z.iso.datetime(),
  })
  .strict();

export type ClientListItem = z.infer<typeof ClientListItemSchema>;

export const ClientListSchema = z
  .object({
    clients: z.array(ClientListItemSchema),
    nextCursor: z.string().min(1).max(512).nullable(),
  })
  .strict();

export type ClientList = z.infer<typeof ClientListSchema>;

export const CLIENT_LIST_STATE_FILTERS = ['active', 'archived', 'all'] as const;

/**
 * `heads`: clients with at least one visible group member (group filter
 * options). `eligible_parents`: clients that are not themselves members, so
 * they can be chosen as a parent (the form's "Parent client" options).
 */
export const CLIENT_GROUPING_FILTERS = ['heads', 'eligible_parents'] as const;

/** Query-string contract for `GET /api/v1/clients`. Archived records are hidden by default. */
export const ClientListQuerySchema = z
  .object({
    q: z
      .string()
      .trim()
      .max(CLIENT_LIMITS.searchMax, 'Use a shorter search.')
      .transform((value) => (value.length === 0 ? undefined : value))
      .optional(),
    type: ClientTypeSchema.optional(),
    /** A user ID, or `unassigned` for clients without a manager. */
    manager: z.union([UuidSchema, z.literal('unassigned')]).optional(),
    state: z.enum(CLIENT_LIST_STATE_FILTERS).default('active'),
    /** A group head's client ID: the head and all its visible members. */
    group: UuidSchema.optional(),
    grouping: z.enum(CLIENT_GROUPING_FILTERS).optional(),
    /** Only clients registered for GST or for PST (Epic 10). */
    registration: z.enum(['gst', 'pst']).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict();

export type ClientListQuery = z.infer<typeof ClientListQuerySchema>;

export const ClientAssigneeListSchema = z
  .object({
    assignees: z.array(ClientAssigneeSchema),
  })
  .strict();

export type ClientAssigneeList = z.infer<typeof ClientAssigneeListSchema>;

export const DUPLICATE_MATCH_REASONS = ['cnic', 'ntn', 'email', 'phone', 'name'] as const;
export const DuplicateMatchReasonSchema = z.enum(DUPLICATE_MATCH_REASONS);
export type DuplicateMatchReason = z.infer<typeof DuplicateMatchReasonSchema>;

export const ClientDuplicateMatchSchema = z
  .object({
    clientId: UuidV7Schema,
    clientCode: ClientCodeSchema,
    displayName: z.string().min(1).max(CLIENT_LIMITS.nameMax),
    state: ClientStateSchema,
    reasons: z.array(DuplicateMatchReasonSchema).min(1),
  })
  .strict();

export type ClientDuplicateMatch = z.infer<typeof ClientDuplicateMatchSchema>;

/**
 * `blocking` lists exact identifier matches, which can never be overridden.
 * `warnings` lists email, phone, or normalized-name matches, which a manager
 * or administrator may override with a reason.
 */
export const ClientDuplicateCheckResponseSchema = z
  .object({
    blocking: z.array(ClientDuplicateMatchSchema),
    warnings: z.array(ClientDuplicateMatchSchema),
  })
  .strict();

export type ClientDuplicateCheckResponse = z.infer<typeof ClientDuplicateCheckResponseSchema>;

/** Editable fields named in activity history. Values are never recorded. */
export const CLIENT_FIELDS = [
  'legalName',
  'displayName',
  'cnic',
  'ntn',
  'contacts',
  'notes',
  'onboardedOn',
  'onboardingRemarks',
  'assignedManager',
  'registeredForGst',
  'registeredForPst',
] as const;
export const ClientFieldSchema = z.enum(CLIENT_FIELDS);
export type ClientField = z.infer<typeof ClientFieldSchema>;

export const CLIENT_ACTIVITY_ACTIONS = [
  'client.created',
  'client.updated',
  'client.archived',
  'client.restored',
  'client.duplicate_override',
  'client.group_changed',
  'client.aop_members_changed',
] as const;
export const ClientActivityActionSchema = z.enum(CLIENT_ACTIVITY_ACTIONS);
export type ClientActivityAction = z.infer<typeof ClientActivityActionSchema>;

/**
 * One entry of a client's activity history. It names the fields that changed
 * and, for national identifiers, only the masked new value; field values,
 * notes, and contact details are never part of the history.
 */
export const ClientActivitySchema = z
  .object({
    id: UuidV7Schema,
    occurredAt: z.iso.datetime(),
    action: ClientActivityActionSchema,
    actor: ClientAssigneeSchema.nullable(),
    changedFields: z.array(ClientFieldSchema),
    cnicMasked: MaskedIdentifierSchema.nullable(),
    ntnMasked: MaskedIdentifierSchema.nullable(),
    overrideReason: z.string().max(CLIENT_LIMITS.overrideReasonMax).nullable(),
    /** The closing date and the closing or reopening remarks (TD-209), on those events only. */
    closedOn: ClientDateSchema.nullable(),
    remarks: z.string().max(CLIENT_LIMITS.closingRemarksMax).nullable(),
  })
  .strict();

export type ClientActivity = z.infer<typeof ClientActivitySchema>;

export const ClientActivityListSchema = z
  .object({
    events: z.array(ClientActivitySchema),
    nextCursor: z.string().min(1).max(128).nullable(),
  })
  .strict();

export type ClientActivityList = z.infer<typeof ClientActivityListSchema>;
