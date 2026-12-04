import {
  AUDIT_ACTIONS,
  CLIENT_ACTIVITY_ACTIONS,
  calendarDateIn,
  CLIENT_FIELDS,
  formatClientCode,
  newUuidV7,
  normalizeClientName,
  normalizeCnic,
  normalizeEmail,
  normalizeNtn,
  normalizePhone,
  type AopMemberInput,
  type AuditMetadataValue,
  type Client,
  type ClientActivity,
  type ClientActivityAction,
  type ClientActivityList,
  type ClientAopLink,
  type ClientAssignee,
  type ClientCloseRequest,
  type ClientContact,
  type ClientContactInput,
  type ClientCreateRequest,
  type ClientDuplicateCheckResponse,
  type ClientDuplicateMatch,
  type ClientField,
  type ClientGroupRef,
  type ClientList,
  type ClientListItem,
  type ClientListQuery,
  type ClientReopenRequest,
  type ClientUpdateRequest,
} from '@taxdesk/shared';
import type {
  IdentifierKind,
  IdentifierProtector,
  ProtectedIdentifier,
} from '../../crypto/identifier-protection.js';
import { base64UrlToBytes, bytesToBase64Url } from '../../crypto/encoding.js';
import {
  AopMemberRuleError,
  ClientGroupRuleError,
  DuplicateClientIdentifierError,
  type Repositories,
  type UnitOfWork,
} from '../../repositories/ports.js';
import { appendAuditEvent } from '../auth/audit-service.js';
import { AuthError, forbidden } from '../auth/errors.js';
import type { Actor, UserRecord } from '../auth/types.js';
import {
  canAccessClient,
  canOverrideDuplicateWarning,
  canReadAllClients,
  requireAccessibleClient,
} from './client-access.js';
import {
  clientSortKey,
  type AopMemberRecord,
  type ClientChanges,
  type ClientContactRecord,
  type ClientListCursor,
  type ClientRecord,
  type ClientSearchTerms,
  type DuplicateCandidate,
} from './types.js';

export interface ClientServiceDependencies {
  readonly repositories: Repositories;
  readonly unitOfWork: UnitOfWork;
  readonly identifiers: IdentifierProtector | null;
  readonly clock: () => Date;
}

const ENTITY_TYPE = 'client';
const DEFAULT_TIMEZONE = 'Asia/Karachi';

/** A date field that breaks a rule (TD-209). */
function dateInvalid(field: string, message: string): AuthError {
  return new AuthError(400, 'VALIDATION_FAILED', message, { errors: [{ field, message }] });
}

function stalePrecondition(): AuthError {
  return new AuthError(
    412,
    'PRECONDITION_FAILED',
    'This client changed since you loaded it. Refresh, review the latest values, and save again.',
  );
}

function identifierExists(): AuthError {
  return new AuthError(
    409,
    'CLIENT_IDENTIFIER_EXISTS',
    'A client with this CNIC or NTN already exists. Open the existing client instead.',
  );
}

/** A parent client choice that breaks a group rule (TD-207). */
function groupInvalid(message: string): AuthError {
  return new AuthError(409, 'CLIENT_GROUP_INVALID', message, {
    errors: [{ field: 'parentClientId', message }],
  });
}

const GROUP_RULE_MESSAGE =
  'This parent client is not allowed. Groups are one level deep: choose an active client that is not itself part of a group.';

function toGroupRef(record: ClientRecord): ClientGroupRef {
  return {
    id: record.id,
    clientCode: record.clientCode,
    displayName: record.displayName,
    state: record.deletedAt === null ? 'active' : 'archived',
  };
}

/** An AOP member list that breaks a membership rule (TD-208). */
function aopMembersInvalid(message: string): AuthError {
  return new AuthError(409, 'CLIENT_AOP_MEMBERS_INVALID', message, {
    errors: [{ field: 'members', message }],
  });
}

const AOP_MEMBER_RULE_MESSAGE =
  'An AOP member must be an active individual client. Remove the highlighted member and save again.';

function toAopLink(record: ClientRecord, shareBasisPoints: number | null): ClientAopLink {
  return { ...toGroupRef(record), shareBasisPoints };
}

/** The member-list difference recorded by `client.aop_members_changed`. */
interface AopMemberDiff {
  readonly added: readonly AopMemberRecord[];
  readonly removed: readonly AopMemberRecord[];
  readonly reshared: readonly {
    readonly before: AopMemberRecord;
    readonly after: AopMemberRecord;
  }[];
}

function diffAopMembers(
  current: readonly AopMemberRecord[],
  next: readonly AopMemberRecord[],
): AopMemberDiff {
  const currentById = new Map(current.map((member) => [member.memberClientId, member]));
  const nextIds = new Set(next.map((member) => member.memberClientId));
  const added: AopMemberRecord[] = [];
  const reshared: { before: AopMemberRecord; after: AopMemberRecord }[] = [];
  for (const member of next) {
    const before = currentById.get(member.memberClientId);
    if (before === undefined) {
      added.push(member);
    } else if (before.shareBasisPoints !== member.shareBasisPoints) {
      reshared.push({ before, after: member });
    }
  }
  return {
    added,
    removed: current.filter((member) => !nextIds.has(member.memberClientId)),
    reshared,
  };
}

/** The `client.aop_members_changed` metadata keys that name member client codes. */
const AOP_MEMBER_CODE_KEYS = ['addedCodes', 'removedCodes', 'resharedCodes'] as const;

function shareText(share: number | null): string {
  return share === null ? '' : String(share);
}

function byDisplayName(left: ClientRecord, right: ClientRecord): number {
  const leftKey = clientSortKey(left.displayName);
  const rightKey = clientSortKey(right.displayName);
  return leftKey === rightKey ? left.id.localeCompare(right.id) : leftKey < rightKey ? -1 : 1;
}

/** Maps repository write errors to the client API's conflict responses. */
function mapWriteError(error: unknown): never {
  if (error instanceof DuplicateClientIdentifierError) {
    throw identifierExists();
  }
  if (error instanceof ClientGroupRuleError) {
    throw groupInvalid(GROUP_RULE_MESSAGE);
  }
  if (error instanceof AopMemberRuleError) {
    throw aopMembersInvalid(AOP_MEMBER_RULE_MESSAGE);
  }
  throw error;
}

function protectionUnavailable(): AuthError {
  return new AuthError(
    503,
    'SERVICE_UNAVAILABLE',
    'Client identifier protection is not configured for this deployment.',
  );
}

function encodeCursor(cursor: ClientListCursor): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify([cursor.sortKey, cursor.id])));
}

function decodeCursor(value: string): ClientListCursor {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(base64UrlToBytes(value)));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(parsed[1])
    ) {
      return { sortKey: parsed[0], id: parsed[1] };
    }
  } catch {
    // Fall through to the validation error.
  }
  throw new AuthError(400, 'VALIDATION_FAILED', 'The page cursor is not valid.', {
    errors: [{ field: 'cursor', message: 'The page cursor is not valid.' }],
  });
}

function toContactDto(contact: ClientContactRecord): ClientContact {
  return {
    id: contact.id,
    name: contact.name,
    relationship: contact.relationship,
    email: contact.email,
    phone: contact.phone,
    isPrimary: contact.isPrimary,
  };
}

function contactRecords(
  clientId: string,
  contacts: readonly ClientContactInput[],
  now: Date,
): ClientContactRecord[] {
  return contacts.map((contact, position) => ({
    id: newUuidV7(now.getTime()),
    clientId,
    position,
    name: contact.name,
    relationship:
      contact.relationship === undefined || contact.relationship.length === 0
        ? null
        : contact.relationship,
    email: contact.email ?? null,
    emailNormalized: contact.email === undefined ? null : normalizeEmail(contact.email),
    phone: contact.phone ?? null,
    phoneNormalized: contact.phone === undefined ? null : normalizePhone(contact.phone),
    isPrimary: contact.isPrimary,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    version: 1,
  }));
}

/** Contact lists compare by their visible content, ignoring IDs and timestamps. */
function contactsEqual(
  left: readonly ClientContactRecord[],
  right: readonly ClientContactRecord[],
): boolean {
  const fingerprint = (contacts: readonly ClientContactRecord[]) =>
    JSON.stringify(contacts.map((c) => [c.name, c.relationship, c.email, c.phone, c.isPrimary]));
  return fingerprint(left) === fingerprint(right);
}

function displayNameFor(legalName: string, displayName: string | undefined): string {
  return displayName === undefined || displayName.length === 0 ? legalName : displayName;
}

/**
 * A registration flag's "since" time after an update: omitted keeps it,
 * turning it on keeps an existing time or records `now`, turning it off clears it.
 */
function nextRegistrationSince(
  current: string | null,
  requested: boolean | undefined,
  now: Date,
): string | null {
  if (requested === undefined) {
    return current;
  }
  if (!requested) {
    return null;
  }
  return current ?? now.toISOString();
}

/**
 * Client master records: creation with duplicate detection, optimistic
 * updates, archive/restore, search, and audit-safe activity history. Every
 * rule here is enforced server-side; the web form only mirrors it.
 */
export class ClientService {
  constructor(private readonly dependencies: ClientServiceDependencies) {}

  private get repositories(): Repositories {
    return this.dependencies.repositories;
  }

  private requireProtector(): IdentifierProtector {
    if (this.dependencies.identifiers === null) {
      throw protectionUnavailable();
    }
    return this.dependencies.identifiers;
  }

  private async protect(kind: IdentifierKind, raw: string): Promise<ProtectedIdentifier> {
    const digits = kind === 'cnic' ? normalizeCnic(raw) : normalizeNtn(raw);
    if (digits === null) {
      throw new AuthError(400, 'VALIDATION_FAILED', 'Check the highlighted fields.', {
        errors: [{ field: kind, message: `Enter a valid ${kind.toUpperCase()}.` }],
      });
    }
    return await this.requireProtector().protect(kind, digits);
  }

  /** Active staff who may be named as a client's assigned manager. */
  async listAssignees(): Promise<ClientAssignee[]> {
    const users = await this.repositories.users.list();
    return users
      .filter((user) => user.status === 'active')
      .map((user) => ({ id: user.id, displayName: user.displayName }))
      .sort((left, right) => left.displayName.localeCompare(right.displayName));
  }

  private async assertAssignable(userId: string | null): Promise<void> {
    if (userId === null) {
      return;
    }
    const user = await this.repositories.users.findById(userId);
    if (user?.status !== 'active') {
      throw new AuthError(400, 'ASSIGNEE_INVALID', 'Choose an active staff member as manager.', {
        errors: [{ field: 'assignedManagerUserId', message: 'Choose an active staff member.' }],
      });
    }
  }

  private assigneeLookup(): (id: string | null) => Promise<ClientAssignee | null> {
    const cache = new Map<string, UserRecord | null>();
    return async (id) => {
      if (id === null) {
        return null;
      }
      if (!cache.has(id)) {
        cache.set(id, await this.repositories.users.findById(id));
      }
      const user = cache.get(id) ?? null;
      return user === null ? null : { id: user.id, displayName: user.displayName };
    };
  }

  /**
   * Checks the one-level group rule for giving `clientId` (`null` while
   * creating) the parent `parent`. It runs before the write for a clear error
   * and again on locked rows inside the unit of work. A parent the actor
   * cannot see is treated as missing.
   */
  private assertParentAllowed(
    actor: Actor,
    clientId: string | null,
    parent: ClientRecord | null,
    hasMembers: boolean,
  ): void {
    if (parent === null || !canAccessClient(actor, parent)) {
      throw groupInvalid('Choose an active client you can see as the parent client.');
    }
    if (parent.id === clientId) {
      throw groupInvalid('A client cannot be its own parent client.');
    }
    if (parent.deletedAt !== null) {
      throw groupInvalid('This client is closed. Reopen it before choosing it as a parent client.');
    }
    if (parent.parentClientId !== null) {
      throw groupInvalid(
        'This client is already part of a group, so it cannot be a parent client. Groups are one level deep.',
      );
    }
    if (hasMembers) {
      throw groupInvalid(
        'This client has group members, so it cannot be given a parent client. Groups are one level deep.',
      );
    }
  }

  /**
   * Locks the client (when it exists) and the new parent, in ID order, then
   * re-checks the group rule on their current rows. A concurrent change that
   * gives the parent a parent, or the client a member, either waits for this
   * lock or is seen here, so the rule holds without relying on the trigger.
   */
  private async lockAndCheckParent(
    repositories: Repositories,
    actor: Actor,
    clientId: string | null,
    parentId: string,
  ): Promise<ClientRecord> {
    const locked = await repositories.clients.lockForGrouping(
      clientId === null ? [parentId] : [clientId, parentId],
    );
    const parent = locked.find((record) => record.id === parentId) ?? null;
    const hasMembers =
      clientId !== null && (await repositories.clients.listMembers([clientId])).length > 0;
    this.assertParentAllowed(actor, clientId, parent, hasMembers);
    if (parent === null) {
      // Unreachable: the rule above refuses a missing parent.
      throw groupInvalid('Choose an active client you can see as the parent client.');
    }
    return parent;
  }

  private async toClient(actor: Actor, record: ClientRecord): Promise<Client> {
    const contacts = await this.repositories.clients.listContacts([record.id]);
    const lookup = this.assigneeLookup();
    const parent =
      record.parentClientId === null
        ? null
        : await this.repositories.clients.findById(record.parentClientId);
    const members = (await this.repositories.clients.listMembers([record.id]))
      .filter((member) => canAccessClient(actor, member))
      .sort(byDisplayName);
    const { aopMembers, aopMemberships } = await this.aopLinks(actor, record);
    return {
      id: record.id,
      clientCode: record.clientCode,
      type: record.type,
      legalName: record.legalName,
      displayName: record.displayName,
      cnicMasked: record.cnic?.masked ?? null,
      ntnMasked: record.ntn?.masked ?? null,
      contacts: contacts.map(toContactDto),
      notes: record.notes,
      assignedManager: await lookup(record.assignedManagerUserId),
      parentClient: parent !== null && canAccessClient(actor, parent) ? toGroupRef(parent) : null,
      groupMembers: members.map(toGroupRef),
      aopMembers,
      aopMemberships,
      registeredForGst: record.salesTax.gstSince !== null,
      registeredForPst: record.salesTax.pstSince !== null,
      onboardedOn: record.onboardedOn,
      onboardingRemarks: record.onboardingRemarks,
      state: record.deletedAt === null ? 'active' : 'archived',
      archivedAt: record.deletedAt,
      closedOn: record.closedOn,
      closingRemarks: record.closingRemarks,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      version: record.version,
    };
  }

  /**
   * An AOP's members and an individual's AOPs (TD-208), visible clients only.
   * A hidden client is left out rather than counted, as for groups.
   */
  private async aopLinks(
    actor: Actor,
    record: ClientRecord,
  ): Promise<{ aopMembers: ClientAopLink[]; aopMemberships: ClientAopLink[] }> {
    const links =
      record.type === 'aop'
        ? await this.repositories.clients.listAopMembers([record.id])
        : record.type === 'individual'
          ? await this.repositories.clients.listAopMemberships([record.id])
          : [];
    if (links.length === 0) {
      return { aopMembers: [], aopMemberships: [] };
    }
    const otherId = (link: AopMemberRecord): string =>
      record.type === 'aop' ? link.memberClientId : link.aopClientId;
    const others = new Map(
      (await this.repositories.clients.findByIds(links.map(otherId)))
        .filter((other) => canAccessClient(actor, other))
        .map((other) => [other.id, other]),
    );
    const visible = links
      .flatMap((link) => {
        const other = others.get(otherId(link));
        return other === undefined ? [] : [{ other, share: link.shareBasisPoints }];
      })
      .sort((left, right) => byDisplayName(left.other, right.other))
      .map(({ other, share }) => toAopLink(other, share));
    return record.type === 'aop'
      ? { aopMembers: visible, aopMemberships: [] }
      : { aopMembers: [], aopMemberships: visible };
  }

  /**
   * Checks a requested AOP member list (TD-208) before the write, and again on
   * locked rows inside the unit of work. Members already on the list may stay
   * when archived; a member being added must be an active individual. A
   * member the actor cannot see is treated as missing.
   */
  private assertAopMembersAllowed(
    actor: Actor,
    aopId: string,
    requested: readonly AopMemberInput[],
    currentIds: ReadonlySet<string>,
    records: readonly ClientRecord[],
  ): void {
    const byId = new Map(records.map((record) => [record.id, record]));
    for (const member of requested) {
      if (currentIds.has(member.clientId)) {
        continue;
      }
      const record = byId.get(member.clientId);
      if (record === undefined || !canAccessClient(actor, record) || record.id === aopId) {
        throw aopMembersInvalid('Choose individual clients you can see as AOP members.');
      }
      if (record.type !== 'individual') {
        throw aopMembersInvalid(
          `${record.clientCode} is not an individual. Only individual clients can be AOP members.`,
        );
      }
      if (record.deletedAt !== null) {
        throw aopMembersInvalid(
          `${record.clientCode} is closed. Reopen it before adding it as an AOP member.`,
        );
      }
    }
  }

  /** `client.aop_members_changed` records client codes and shares only. */
  private async appendAopMembersChanged(
    repositories: Repositories,
    now: Date,
    input: {
      readonly actor: Actor;
      readonly requestId: string;
      readonly aop: ClientRecord;
      readonly diff: AopMemberDiff;
      readonly memberCount: number;
    },
  ): Promise<void> {
    const codes = new Map(
      (
        await repositories.clients.findByIds([
          ...input.diff.added.map((member) => member.memberClientId),
          ...input.diff.removed.map((member) => member.memberClientId),
          ...input.diff.reshared.map((change) => change.after.memberClientId),
        ])
      ).map((record) => [record.id, record.clientCode]),
    );
    const code = (member: AopMemberRecord): string => codes.get(member.memberClientId) ?? '';
    await appendAuditEvent(repositories.audit, now, {
      actorUserId: input.actor.userId,
      action: AUDIT_ACTIONS.clientAopMembersChanged,
      entityType: ENTITY_TYPE,
      entityId: input.aop.id,
      requestId: input.requestId,
      metadata: {
        clientCode: input.aop.clientCode,
        memberCount: input.memberCount,
        addedCodes: input.diff.added.map(code).join(','),
        addedShares: input.diff.added.map((member) => shareText(member.shareBasisPoints)).join(','),
        removedCodes: input.diff.removed.map(code).join(','),
        removedShares: input.diff.removed
          .map((member) => shareText(member.shareBasisPoints))
          .join(','),
        resharedCodes: input.diff.reshared.map((change) => code(change.after)).join(','),
        previousShares: input.diff.reshared
          .map((change) => shareText(change.before.shareBasisPoints))
          .join(','),
        shares: input.diff.reshared
          .map((change) => shareText(change.after.shareBasisPoints))
          .join(','),
      },
    });
  }

  async getClient(actor: Actor, clientId: string): Promise<Client> {
    const record = requireAccessibleClient(
      actor,
      await this.repositories.clients.findById(clientId),
    );
    return await this.toClient(actor, record);
  }

  private async searchTerms(q: string): Promise<ClientSearchTerms> {
    const name = normalizeClientName(q);
    const digits = q.replace(/\D/gu, '');
    const phoneShaped = /^[+\d\s()-]+$/u.test(q) && digits.length >= 4;
    const identifierIndexes: string[] = [];
    const protector = this.dependencies.identifiers;
    // Identifier search is exact and only possible through the blind index; it
    // is skipped (not failed) if the deployment lacks the index key.
    if (protector !== null) {
      const cnic = normalizeCnic(q);
      if (cnic !== null) {
        identifierIndexes.push(await protector.blindIndex('cnic', cnic));
      }
      const ntn = normalizeNtn(q);
      if (ntn !== null) {
        identifierIndexes.push(await protector.blindIndex('ntn', ntn));
      }
    }
    return {
      code: q.toUpperCase(),
      name: name.length === 0 ? null : name,
      email: normalizeEmail(q),
      phone: phoneShaped ? normalizePhone(q) : null,
      identifierIndexes,
    };
  }

  async listClients(actor: Actor, query: ClientListQuery): Promise<ClientList> {
    if (query.group !== undefined) {
      // The group filter names a head the actor must be able to see.
      requireAccessibleClient(actor, await this.repositories.clients.findById(query.group));
    }
    const page = await this.repositories.clients.list({
      search: query.q === undefined ? null : await this.searchTerms(query.q),
      type: query.type ?? null,
      registration: query.registration ?? null,
      manager: query.manager ?? null,
      state: query.state,
      restrictToManagerUserId: canReadAllClients(actor) ? null : actor.userId,
      groupClientId: query.group ?? null,
      grouping: query.grouping ?? null,
      limit: query.limit,
      after: query.cursor === undefined ? null : decodeCursor(query.cursor),
    });
    const contacts = await this.repositories.clients.listContacts(
      page.clients.map((client) => client.id),
    );
    const primaryByClient = new Map<string, ClientContactRecord>();
    for (const contact of contacts) {
      const existing = primaryByClient.get(contact.clientId);
      if (existing === undefined || (contact.isPrimary && !existing.isPrimary)) {
        primaryByClient.set(contact.clientId, contact);
      }
    }
    const parentIds = [...new Set(page.clients.flatMap((client) => client.parentClientId ?? []))];
    const visibleParents = new Map(
      (await this.repositories.clients.findByIds(parentIds))
        .filter((parent) => canAccessClient(actor, parent))
        .map((parent) => [parent.id, parent]),
    );
    // Only visible members are counted: a count would disclose hidden clients.
    const memberCounts = new Map<string, number>();
    for (const member of await this.repositories.clients.listMembers(
      page.clients.map((client) => client.id),
    )) {
      if (member.parentClientId !== null && canAccessClient(actor, member)) {
        memberCounts.set(member.parentClientId, (memberCounts.get(member.parentClientId) ?? 0) + 1);
      }
    }
    const lookup = this.assigneeLookup();
    const clients: ClientListItem[] = [];
    for (const record of page.clients) {
      const primary = primaryByClient.get(record.id);
      const parent =
        record.parentClientId === null ? undefined : visibleParents.get(record.parentClientId);
      clients.push({
        id: record.id,
        clientCode: record.clientCode,
        type: record.type,
        legalName: record.legalName,
        displayName: record.displayName,
        cnicMasked: record.cnic?.masked ?? null,
        ntnMasked: record.ntn?.masked ?? null,
        primaryContact: primary === undefined ? null : toContactDto(primary),
        assignedManager: await lookup(record.assignedManagerUserId),
        parentClient: parent === undefined ? null : toGroupRef(parent),
        memberCount: memberCounts.get(record.id) ?? 0,
        registeredForGst: record.salesTax.gstSince !== null,
        registeredForPst: record.salesTax.pstSince !== null,
        onboardedOn: record.onboardedOn,
        state: record.deletedAt === null ? 'active' : 'archived',
        closedOn: record.closedOn,
        updatedAt: record.updatedAt,
      });
    }
    const last = page.clients.at(-1);
    return {
      clients,
      nextCursor:
        page.hasMore && last !== undefined
          ? encodeCursor({ sortKey: clientSortKey(last.displayName), id: last.id })
          : null,
    };
  }

  private async findDuplicates(
    request: ClientCreateRequest,
    cnic: ProtectedIdentifier | null,
    ntn: ProtectedIdentifier | null,
  ): Promise<{ blocking: DuplicateCandidate[]; warnings: DuplicateCandidate[] }> {
    const emails = request.contacts
      .flatMap((contact) => (contact.email === undefined ? [] : [normalizeEmail(contact.email)]))
      .filter((value, index, all) => all.indexOf(value) === index);
    const phones = request.contacts
      .flatMap((contact) => (contact.phone === undefined ? [] : [normalizePhone(contact.phone)]))
      .filter((value, index, all) => all.indexOf(value) === index);
    const candidates = await this.repositories.clients.findDuplicateCandidates({
      cnicIndex: cnic?.blindIndex ?? null,
      ntnIndex: ntn?.blindIndex ?? null,
      emails,
      phones,
      normalizedName: normalizeClientName(request.legalName),
      excludeClientId: null,
    });
    const blocking = candidates.filter((candidate) =>
      candidate.reasons.some((reason) => reason === 'cnic' || reason === 'ntn'),
    );
    const warnings = candidates.filter((candidate) => !blocking.includes(candidate));
    return { blocking, warnings };
  }

  private async protectCreateIdentifiers(request: ClientCreateRequest): Promise<{
    cnic: ProtectedIdentifier | null;
    ntn: ProtectedIdentifier | null;
  }> {
    const cnic = request.type === 'individual' ? await this.protect('cnic', request.cnic) : null;
    const ntn = request.ntn === undefined ? null : await this.protect('ntn', request.ntn);
    return { cnic, ntn };
  }

  /** Read-only duplicate preview shown before creation. */
  async checkDuplicates(request: ClientCreateRequest): Promise<ClientDuplicateCheckResponse> {
    const { cnic, ntn } = await this.protectCreateIdentifiers(request);
    const { blocking, warnings } = await this.findDuplicates(request, cnic, ntn);
    const toMatch = (candidate: DuplicateCandidate): ClientDuplicateMatch => ({
      clientId: candidate.client.id,
      clientCode: candidate.client.clientCode,
      displayName: candidate.client.displayName,
      state: candidate.client.deletedAt === null ? 'active' : 'archived',
      reasons: [...candidate.reasons],
    });
    return { blocking: blocking.map(toMatch), warnings: warnings.map(toMatch) };
  }

  /** Today in the firm's timezone, `YYYY-MM-DD`. */
  private async today(now: Date): Promise<string> {
    const firm = await this.repositories.firm.get();
    return calendarDateIn(firm?.timezone ?? DEFAULT_TIMEZONE, now);
  }

  async createClient(input: {
    readonly actor: Actor;
    readonly request: ClientCreateRequest;
    readonly requestId: string;
  }): Promise<Client> {
    const { actor, request } = input;
    const now = this.dependencies.clock();
    const today = await this.today(now);
    const onboardedOn = request.onboardedOn ?? today;
    if (onboardedOn > today) {
      throw dateInvalid('onboardedOn', 'The onboarding date cannot be in the future.');
    }
    await this.assertAssignable(request.assignedManagerUserId);
    const { cnic, ntn } = await this.protectCreateIdentifiers(request);
    const { blocking, warnings } = await this.findDuplicates(request, cnic, ntn);
    if (blocking.length > 0) {
      throw identifierExists();
    }
    const overrideReason = request.duplicateOverrideReason;
    if (warnings.length > 0) {
      if (overrideReason === undefined) {
        throw new AuthError(
          409,
          'CLIENT_DUPLICATE_WARNING',
          'This client may already exist. Review the possible duplicates before creating it.',
        );
      }
      if (!canOverrideDuplicateWarning(actor)) {
        throw forbidden('Only a manager or administrator can override a duplicate warning.');
      }
    }
    const parentClientId = request.parentClientId ?? null;
    if (parentClientId !== null) {
      this.assertParentAllowed(
        actor,
        null,
        await this.repositories.clients.findById(parentClientId),
        false,
      );
    }

    const clientId = newUuidV7(now.getTime());
    const displayName = displayNameFor(request.legalName, request.displayName);
    const created = await this.dependencies.unitOfWork
      .run(async (repositories) => {
        const parent =
          parentClientId === null
            ? null
            : await this.lockAndCheckParent(repositories, actor, null, parentClientId);
        const clientCode = formatClientCode(await repositories.clients.nextClientNumber());
        const record: ClientRecord = {
          id: clientId,
          clientCode,
          type: request.type,
          legalName: request.legalName,
          displayName,
          normalizedName: normalizeClientName(request.legalName),
          normalizedDisplayName: normalizeClientName(displayName),
          cnic,
          ntn,
          identifierKeyVersion:
            cnic === null && ntn === null ? null : this.requireProtector().keyVersion,
          notes: request.notes ?? '',
          assignedManagerUserId: request.assignedManagerUserId,
          parentClientId,
          salesTax: {
            gstSince: request.registeredForGst === true ? now.toISOString() : null,
            pstSince: request.registeredForPst === true ? now.toISOString() : null,
          },
          createdBy: actor.userId,
          deletedAt: null,
          onboardedOn,
          onboardingRemarks: request.onboardingRemarks ?? '',
          closedOn: null,
          closingRemarks: null,
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
          version: 1,
        };
        await repositories.clients.create(record, contactRecords(clientId, request.contacts, now));
        await appendAuditEvent(repositories.audit, now, {
          actorUserId: actor.userId,
          action: AUDIT_ACTIONS.clientCreated,
          entityType: ENTITY_TYPE,
          entityId: clientId,
          requestId: input.requestId,
          metadata: {
            clientCode,
            clientType: request.type,
            cnicMasked: cnic?.masked ?? null,
            ntnMasked: ntn?.masked ?? null,
            registeredForGst: request.registeredForGst === true,
            registeredForPst: request.registeredForPst === true,
            onboardedOn,
          },
        });
        if (warnings.length > 0 && overrideReason !== undefined) {
          await appendAuditEvent(repositories.audit, now, {
            actorUserId: actor.userId,
            action: AUDIT_ACTIONS.clientDuplicateOverride,
            entityType: ENTITY_TYPE,
            entityId: clientId,
            requestId: input.requestId,
            metadata: {
              reason: overrideReason,
              matchedClients: warnings
                .map((warning) => warning.client.clientCode)
                .join(',')
                .slice(0, 500),
              matchReasons: [...new Set(warnings.flatMap((warning) => warning.reasons))].join(','),
            },
          });
        }
        if (parent !== null) {
          await this.appendGroupChanged(repositories, now, {
            actor,
            requestId: input.requestId,
            client: record,
            previousParent: null,
            parent,
          });
        }
        return record;
      })
      .catch(mapWriteError);
    return await this.toClient(actor, created);
  }

  async updateClient(input: {
    readonly actor: Actor;
    readonly clientId: string;
    readonly request: ClientUpdateRequest;
    readonly expectedVersion: number;
    readonly requestId: string;
  }): Promise<Client> {
    const { actor, request } = input;
    const now = this.dependencies.clock();
    const current = requireAccessibleClient(
      actor,
      await this.repositories.clients.findById(input.clientId),
    );
    if (current.version !== input.expectedVersion) {
      throw stalePrecondition();
    }
    if (current.deletedAt !== null) {
      throw new AuthError(409, 'CLIENT_ARCHIVED', 'Reopen this client before editing it.');
    }
    if (request.type !== current.type) {
      throw new AuthError(400, 'VALIDATION_FAILED', 'A client type cannot change.', {
        errors: [{ field: 'type', message: 'A client type cannot change.' }],
      });
    }
    if (request.assignedManagerUserId !== current.assignedManagerUserId) {
      await this.assertAssignable(request.assignedManagerUserId);
    }
    // An omitted parent keeps the stored link (TD-207).
    const parentClientId =
      request.parentClientId === undefined ? current.parentClientId : request.parentClientId;
    const parentChanged = parentClientId !== current.parentClientId;
    if (parentChanged && parentClientId !== null) {
      this.assertParentAllowed(
        actor,
        current.id,
        await this.repositories.clients.findById(parentClientId),
        (await this.repositories.clients.listMembers([current.id])).length > 0,
      );
    }

    // An AOP's member list (TD-208): omitted keeps the stored list.
    const requestedMembers =
      request.type === 'aop' && request.members !== undefined ? request.members : null;
    let currentMembers: AopMemberRecord[] = [];
    let nextMembers: AopMemberRecord[] = [];
    let memberDiff: AopMemberDiff = { added: [], removed: [], reshared: [] };
    if (requestedMembers !== null) {
      if (!canReadAllClients(actor)) {
        throw forbidden(
          'Only staff who can see every client can change an AOP’s members, so no member is removed unseen.',
        );
      }
      currentMembers = await this.repositories.clients.listAopMembers([current.id]);
      const currentById = new Map(currentMembers.map((member) => [member.memberClientId, member]));
      this.assertAopMembersAllowed(
        actor,
        current.id,
        requestedMembers,
        new Set(currentById.keys()),
        await this.repositories.clients.findByIds(
          requestedMembers.map((member) => member.clientId),
        ),
      );
      nextMembers = requestedMembers.map((member) => ({
        aopClientId: current.id,
        memberClientId: member.clientId,
        shareBasisPoints: member.shareBasisPoints,
        createdAt: currentById.get(member.clientId)?.createdAt ?? now.toISOString(),
      }));
      memberDiff = diffAopMembers(currentMembers, nextMembers);
    }
    const membersChanged =
      memberDiff.added.length > 0 ||
      memberDiff.removed.length > 0 ||
      memberDiff.reshared.length > 0;

    const changed: ClientField[] = [];
    let cnic = current.cnic;
    if (request.type === 'individual' && request.cnic !== undefined) {
      const next = await this.protect('cnic', request.cnic);
      if (next.blindIndex !== current.cnic?.blindIndex) {
        cnic = next;
        changed.push('cnic');
      }
    }
    let ntn = current.ntn;
    if (request.ntn === null) {
      if (current.ntn !== null) {
        ntn = null;
        changed.push('ntn');
      }
    } else if (request.ntn !== undefined) {
      const next = await this.protect('ntn', request.ntn);
      if (next.blindIndex !== current.ntn?.blindIndex) {
        ntn = next;
        changed.push('ntn');
      }
    }

    const displayName = displayNameFor(request.legalName, request.displayName);
    if (request.legalName !== current.legalName) changed.push('legalName');
    if (displayName !== current.displayName) changed.push('displayName');
    if (request.notes !== current.notes) changed.push('notes');
    // Onboarding details (TD-209): omitted keeps the stored value.
    const onboardedOn = request.onboardedOn ?? current.onboardedOn;
    if (onboardedOn !== current.onboardedOn) {
      if (onboardedOn > (await this.today(now))) {
        throw dateInvalid('onboardedOn', 'The onboarding date cannot be in the future.');
      }
      changed.push('onboardedOn');
    }
    const onboardingRemarks = request.onboardingRemarks ?? current.onboardingRemarks;
    if (onboardingRemarks !== current.onboardingRemarks) changed.push('onboardingRemarks');
    if (request.assignedManagerUserId !== current.assignedManagerUserId) {
      changed.push('assignedManager');
    }
    // Sales tax registration (Epic 10): omitted keeps the stored flag; turning
    // a flag on records now, so the first automatic case is for this month.
    const salesTax = {
      gstSince: nextRegistrationSince(current.salesTax.gstSince, request.registeredForGst, now),
      pstSince: nextRegistrationSince(current.salesTax.pstSince, request.registeredForPst, now),
    };
    const gstChanged = (salesTax.gstSince !== null) !== (current.salesTax.gstSince !== null);
    const pstChanged = (salesTax.pstSince !== null) !== (current.salesTax.pstSince !== null);
    if (gstChanged) changed.push('registeredForGst');
    if (pstChanged) changed.push('registeredForPst');
    const currentContacts = await this.repositories.clients.listContacts([current.id]);
    const nextContacts = contactRecords(current.id, request.contacts, now);
    const contactsChanged = !contactsEqual(currentContacts, nextContacts);
    if (contactsChanged) changed.push('contacts');

    if (changed.length === 0 && !parentChanged && !membersChanged) {
      return await this.toClient(actor, current);
    }
    const ordered = CLIENT_FIELDS.filter((field) => changed.includes(field));

    const changes: ClientChanges = {
      legalName: request.legalName,
      displayName,
      normalizedName: normalizeClientName(request.legalName),
      normalizedDisplayName: normalizeClientName(displayName),
      cnic,
      ntn,
      identifierKeyVersion:
        cnic === null && ntn === null
          ? null
          : changed.includes('cnic') || changed.includes('ntn')
            ? this.requireProtector().keyVersion
            : current.identifierKeyVersion,
      notes: request.notes,
      onboardedOn,
      onboardingRemarks,
      assignedManagerUserId: request.assignedManagerUserId,
      parentClientId,
      salesTax,
    };

    const updated = await this.dependencies.unitOfWork
      .run(async (repositories) => {
        const parent =
          parentChanged && parentClientId !== null
            ? await this.lockAndCheckParent(repositories, actor, current.id, parentClientId)
            : null;
        if (membersChanged && memberDiff.added.length > 0) {
          // Lock the members being added so a concurrent archive is seen here.
          const locked = await repositories.clients.lockForGrouping(
            memberDiff.added.map((member) => member.memberClientId),
          );
          this.assertAopMembersAllowed(
            actor,
            current.id,
            memberDiff.added.map((member) => ({
              clientId: member.memberClientId,
              shareBasisPoints: member.shareBasisPoints,
            })),
            new Set(),
            locked,
          );
        }
        const next = await repositories.clients.update({
          id: current.id,
          changes,
          expectedVersion: input.expectedVersion,
          at: now.toISOString(),
        });
        if (next === null) {
          throw stalePrecondition();
        }
        if (contactsChanged) {
          await repositories.clients.replaceContacts(current.id, nextContacts);
        }
        if (membersChanged) {
          await repositories.clients.replaceAopMembers(current.id, nextMembers);
          await this.appendAopMembersChanged(repositories, now, {
            actor,
            requestId: input.requestId,
            aop: current,
            diff: memberDiff,
            memberCount: nextMembers.length,
          });
        }
        if (ordered.length > 0) {
          const metadata: Record<string, AuditMetadataValue> = {
            clientCode: current.clientCode,
            changedFields: ordered.join(','),
          };
          if (ordered.includes('cnic')) metadata['cnicMasked'] = cnic?.masked ?? null;
          if (ordered.includes('ntn')) metadata['ntnMasked'] = ntn?.masked ?? null;
          if (gstChanged) metadata['registeredForGst'] = salesTax.gstSince !== null;
          if (pstChanged) metadata['registeredForPst'] = salesTax.pstSince !== null;
          await appendAuditEvent(repositories.audit, now, {
            actorUserId: actor.userId,
            action: AUDIT_ACTIONS.clientUpdated,
            entityType: ENTITY_TYPE,
            entityId: current.id,
            requestId: input.requestId,
            metadata,
          });
        }
        if (parentChanged) {
          await this.appendGroupChanged(repositories, now, {
            actor,
            requestId: input.requestId,
            client: current,
            previousParent:
              current.parentClientId === null
                ? null
                : await repositories.clients.findById(current.parentClientId),
            parent,
          });
        }
        return next;
      })
      .catch(mapWriteError);
    return await this.toClient(actor, updated);
  }

  /**
   * Whether the actor may see a `client.group_changed` or
   * `client.aop_members_changed` entry: only when every client it names is
   * visible to them. Grouping never widens access, so a
   * link to a hidden client is left out of the activity rather than hinted at.
   */
  private groupChangeVisibility(
    actor: Actor,
  ): (metadata: Readonly<Record<string, unknown>>) => Promise<boolean> {
    if (canReadAllClients(actor)) {
      return () => Promise.resolve(true);
    }
    const visibleByCode = new Map<string, boolean>();
    const visible = async (code: unknown): Promise<boolean> => {
      if (code === null || code === undefined) {
        return true;
      }
      if (typeof code !== 'string') {
        return false;
      }
      if (!visibleByCode.has(code)) {
        const parent = await this.repositories.clients.findByCode(code);
        visibleByCode.set(code, parent !== null && canAccessClient(actor, parent));
      }
      return visibleByCode.get(code) === true;
    };
    return async (metadata) => {
      const codes = [
        metadata['previousParentCode'],
        metadata['parentCode'],
        ...AOP_MEMBER_CODE_KEYS.flatMap((key) => {
          const value = metadata[key];
          return typeof value === 'string' && value.length > 0 ? value.split(',') : [];
        }),
      ];
      for (const code of codes) {
        if (!(await visible(code))) {
          return false;
        }
      }
      return true;
    };
  }

  /** `client.group_changed` records client codes only, never names or identifiers. */
  private async appendGroupChanged(
    repositories: Repositories,
    now: Date,
    input: {
      readonly actor: Actor;
      readonly requestId: string;
      readonly client: ClientRecord;
      readonly previousParent: ClientRecord | null;
      readonly parent: ClientRecord | null;
    },
  ): Promise<void> {
    await appendAuditEvent(repositories.audit, now, {
      actorUserId: input.actor.userId,
      action: AUDIT_ACTIONS.clientGroupChanged,
      entityType: ENTITY_TYPE,
      entityId: input.client.id,
      requestId: input.requestId,
      metadata: {
        clientCode: input.client.clientCode,
        previousParentCode: input.previousParent?.clientCode ?? null,
        parentCode: input.parent?.clientCode ?? null,
      },
    });
  }

  /**
   * Closes a client (TD-209): the firm no longer manages it. A close is an
   * archive that also records the closing date and remarks, so every rule that
   * skips archived clients applies. It is refused while the client has open
   * cases; the check runs under the same lock that case creation takes, so a
   * case cannot be opened between the check and the close.
   */
  async closeClient(input: {
    readonly actor: Actor;
    readonly clientId: string;
    readonly request: ClientCloseRequest;
    readonly expectedVersion: number;
    readonly requestId: string;
  }): Promise<Client> {
    const now = this.dependencies.clock();
    const current = requireAccessibleClient(
      input.actor,
      await this.repositories.clients.findById(input.clientId),
    );
    if (current.version !== input.expectedVersion) {
      throw stalePrecondition();
    }
    if (current.deletedAt !== null) {
      throw new AuthError(409, 'CLIENT_ARCHIVED', 'This client is already closed.');
    }
    const { closedOn, closingRemarks } = input.request;
    if (closedOn > (await this.today(now))) {
      throw dateInvalid('closedOn', 'The closing date cannot be in the future.');
    }
    if (closedOn < current.onboardedOn) {
      throw dateInvalid('closedOn', 'The closing date cannot be before the onboarding date.');
    }
    const updated = await this.dependencies.unitOfWork.run(async (repositories) => {
      await repositories.cases.lockClientForCaseCreation(current.id);
      const openCases = await repositories.cases.countOpenForClient(current.id);
      if (openCases > 0) {
        throw new AuthError(
          409,
          'CLIENT_HAS_OPEN_CASES',
          `This client has ${String(openCases)} open ${openCases === 1 ? 'case' : 'cases'}. Complete, cancel, or archive ${openCases === 1 ? 'it' : 'them'} before closing the client.`,
        );
      }
      const next = await repositories.clients.setArchived({
        id: current.id,
        archivedAt: now.toISOString(),
        closedOn,
        closingRemarks,
        expectedVersion: input.expectedVersion,
        at: now.toISOString(),
      });
      if (next === null) {
        throw stalePrecondition();
      }
      await appendAuditEvent(repositories.audit, now, {
        actorUserId: input.actor.userId,
        action: AUDIT_ACTIONS.clientArchived,
        entityType: ENTITY_TYPE,
        entityId: current.id,
        requestId: input.requestId,
        metadata: { clientCode: current.clientCode, closedOn, remarks: closingRemarks },
      });
      return next;
    });
    return await this.toClient(input.actor, updated);
  }

  /**
   * Reopens a closed client (TD-209). The closing details are cleared from the
   * record; the audit event keeps the closing date and the reopening remark.
   */
  async reopenClient(input: {
    readonly actor: Actor;
    readonly clientId: string;
    readonly request: ClientReopenRequest;
    readonly expectedVersion: number;
    readonly requestId: string;
  }): Promise<Client> {
    const now = this.dependencies.clock();
    const current = requireAccessibleClient(
      input.actor,
      await this.repositories.clients.findById(input.clientId),
    );
    if (current.version !== input.expectedVersion) {
      throw stalePrecondition();
    }
    if (current.deletedAt === null) {
      throw new AuthError(409, 'CLIENT_NOT_ARCHIVED', 'This client is not closed.');
    }
    const updated = await this.dependencies.unitOfWork.run(async (repositories) => {
      const next = await repositories.clients.setArchived({
        id: current.id,
        archivedAt: null,
        closedOn: null,
        closingRemarks: null,
        expectedVersion: input.expectedVersion,
        at: now.toISOString(),
      });
      if (next === null) {
        throw stalePrecondition();
      }
      const metadata: Record<string, AuditMetadataValue> = {
        clientCode: current.clientCode,
        remarks: input.request.remarks,
      };
      if (current.closedOn !== null) {
        metadata['previousClosedOn'] = current.closedOn;
      }
      await appendAuditEvent(repositories.audit, now, {
        actorUserId: input.actor.userId,
        action: AUDIT_ACTIONS.clientRestored,
        entityType: ENTITY_TYPE,
        entityId: current.id,
        requestId: input.requestId,
        metadata,
      });
      return next;
    });
    return await this.toClient(input.actor, updated);
  }

  /**
   * Client activity, newest first. Only allow-listed metadata is mapped:
   * changed field names, masked identifiers, and an override reason.
   */
  async listActivity(input: {
    readonly actor: Actor;
    readonly clientId: string;
    readonly limit: number;
    readonly cursor: string | null;
  }): Promise<ClientActivityList> {
    requireAccessibleClient(input.actor, await this.repositories.clients.findById(input.clientId));
    const page = await this.repositories.audit.listForEntity({
      entityType: ENTITY_TYPE,
      entityId: input.clientId,
      limit: input.limit,
      cursor: input.cursor,
    });
    const lookup = this.assigneeLookup();
    const canSeeGroupChange = this.groupChangeVisibility(input.actor);
    const events: ClientActivity[] = [];
    for (const event of page.events) {
      if (!(CLIENT_ACTIVITY_ACTIONS as readonly string[]).includes(event.action)) {
        continue;
      }
      const metadata = event.metadata;
      if (
        (event.action === AUDIT_ACTIONS.clientGroupChanged ||
          event.action === AUDIT_ACTIONS.clientAopMembersChanged) &&
        !(await canSeeGroupChange(metadata))
      ) {
        continue;
      }
      const changedFields =
        typeof metadata['changedFields'] === 'string'
          ? metadata['changedFields']
              .split(',')
              .filter((field): field is ClientField =>
                (CLIENT_FIELDS as readonly string[]).includes(field),
              )
          : [];
      const masked = (key: string): string | null => {
        const value = metadata[key];
        return typeof value === 'string' ? value : null;
      };
      events.push({
        id: event.id,
        occurredAt: event.occurredAt,
        action: event.action as ClientActivityAction,
        actor: await lookup(event.actorUserId),
        changedFields,
        cnicMasked: masked('cnicMasked'),
        ntnMasked: masked('ntnMasked'),
        overrideReason:
          event.action === AUDIT_ACTIONS.clientDuplicateOverride ? masked('reason') : null,
        closedOn: event.action === AUDIT_ACTIONS.clientArchived ? masked('closedOn') : null,
        remarks:
          event.action === AUDIT_ACTIONS.clientArchived ||
          event.action === AUDIT_ACTIONS.clientRestored
            ? masked('remarks')
            : null,
      });
    }
    return { events, nextCursor: page.nextCursor };
  }
}
