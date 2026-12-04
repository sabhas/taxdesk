import type { ClientType, DuplicateMatchReason } from '@taxdesk/shared';
import type { SqlExecutor, SqlRow } from '@taxdesk/database';
import type { ProtectedIdentifier } from '../crypto/identifier-protection.js';
import type {
  AopMemberRecord,
  ClientContactRecord,
  ClientRecord,
  DuplicateCandidate,
} from '../domain/clients/types.js';
import {
  AopMemberRuleError,
  ClientGroupRuleError,
  DuplicateClientIdentifierError,
  type ClientRepository,
} from './ports.js';

function text(row: SqlRow, key: string): string {
  const value = row[key];
  if (typeof value !== 'string') {
    throw new Error(`Expected a string column "${key}".`);
  }
  return value;
}

function nullableText(row: SqlRow, key: string): string | null {
  const value = row[key];
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new Error(`Expected a nullable string column "${key}".`);
  }
  return value;
}

function integer(row: SqlRow, key: string): number {
  const value = row[key];
  if (typeof value === 'number') {
    return value;
  }
  // bigint sequence values arrive as strings.
  if (typeof value === 'string' && /^\d+$/u.test(value)) {
    return Number(value);
  }
  throw new Error(`Expected an integer column "${key}".`);
}

function nullableInteger(row: SqlRow, key: string): number | null {
  const value = row[key];
  return value === null || value === undefined ? null : integer(row, key);
}

function iso(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string') {
    return new Date(value).toISOString();
  }
  throw new Error('Expected a timestamp column.');
}

function nullableIso(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

/**
 * A `date` column as `YYYY-MM-DD`. The driver returns a `Date` at UTC midnight
 * for a `date` value, so the UTC calendar day is the stored day.
 */
function nullableDate(row: SqlRow, key: string): string | null {
  const value = row[key];
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/u.test(value)) {
    return value.slice(0, 10);
  }
  throw new Error(`Expected a date column "${key}".`);
}

function date(row: SqlRow, key: string): string {
  const value = nullableDate(row, key);
  if (value === null) {
    throw new Error(`Expected a date column "${key}".`);
  }
  return value;
}

function identifier(row: SqlRow, prefix: 'cnic' | 'ntn'): ProtectedIdentifier | null {
  const ciphertext = nullableText(row, `${prefix}_ciphertext`);
  if (ciphertext === null) {
    return null;
  }
  return {
    ciphertext,
    blindIndex: text(row, `${prefix}_blind_index`),
    masked: text(row, `${prefix}_masked`),
  };
}

function mapClient(row: SqlRow): ClientRecord {
  return {
    id: text(row, 'id'),
    clientCode: text(row, 'client_code'),
    type: text(row, 'client_type') as ClientType,
    legalName: text(row, 'legal_name'),
    displayName: text(row, 'display_name'),
    normalizedName: text(row, 'normalized_name'),
    normalizedDisplayName: text(row, 'normalized_display_name'),
    cnic: identifier(row, 'cnic'),
    ntn: identifier(row, 'ntn'),
    identifierKeyVersion: nullableInteger(row, 'identifier_key_version'),
    notes: text(row, 'notes'),
    assignedManagerUserId: nullableText(row, 'assigned_manager_user_id'),
    parentClientId: nullableText(row, 'parent_client_id'),
    salesTax: {
      gstSince: nullableIso(row['gst_registered_since']),
      pstSince: nullableIso(row['pst_registered_since']),
    },
    createdBy: nullableText(row, 'created_by'),
    deletedAt: nullableIso(row['deleted_at']),
    onboardedOn: date(row, 'onboarded_on'),
    onboardingRemarks: text(row, 'onboarding_remarks'),
    closedOn: nullableDate(row, 'closed_on'),
    closingRemarks: nullableText(row, 'closing_remarks'),
    createdAt: iso(row['created_at']),
    updatedAt: iso(row['updated_at']),
    version: integer(row, 'version'),
  };
}

function mapContact(row: SqlRow): ClientContactRecord {
  const isPrimary = row['is_primary'];
  if (typeof isPrimary !== 'boolean') {
    throw new Error('Expected a boolean column "is_primary".');
  }
  return {
    id: text(row, 'id'),
    clientId: text(row, 'client_id'),
    position: integer(row, 'position'),
    name: text(row, 'name'),
    relationship: nullableText(row, 'relationship'),
    email: nullableText(row, 'email'),
    emailNormalized: nullableText(row, 'email_normalized'),
    phone: nullableText(row, 'phone'),
    phoneNormalized: nullableText(row, 'phone_normalized'),
    isPrimary,
    createdAt: iso(row['created_at']),
    updatedAt: iso(row['updated_at']),
    version: integer(row, 'version'),
  };
}

function mapAopMember(row: SqlRow): AopMemberRecord {
  return {
    aopClientId: text(row, 'aop_client_id'),
    memberClientId: text(row, 'member_client_id'),
    shareBasisPoints: nullableInteger(row, 'share_basis_points'),
    createdAt: iso(row['created_at']),
  };
}

/** The type trigger, the self check, and the share range of migration 0015. */
const AOP_MEMBER_CONSTRAINTS = new Set([
  'aop_members_types',
  'aop_members_not_self',
  'aop_members_share_basis_points_check',
]);

const IDENTIFIER_CONSTRAINTS = new Set([
  'clients_cnic_blind_index_key',
  'clients_ntn_blind_index_key',
]);

/** The self-parent check and the flat-group trigger (migration 0011). */
const GROUP_CONSTRAINTS = new Set(['clients_not_own_parent', 'clients_flat_group']);

function constraintOf(error: unknown): { code: unknown; constraint: string } | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }
  const record = error as { code?: unknown; constraint_name?: unknown; constraint?: unknown };
  return {
    code: record.code,
    constraint: String(record.constraint_name ?? record.constraint),
  };
}

/**
 * Maps a unique violation on a blind index to the domain's duplicate error,
 * and a group-rule violation to the domain's group error.
 */
async function guardIdentifiers<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const violation = constraintOf(error);
    if (violation?.code === '23505' && IDENTIFIER_CONSTRAINTS.has(violation.constraint)) {
      throw new DuplicateClientIdentifierError();
    }
    if (violation?.code === '23514' && GROUP_CONSTRAINTS.has(violation.constraint)) {
      throw new ClientGroupRuleError();
    }
    if (
      (violation?.code === '23514' && AOP_MEMBER_CONSTRAINTS.has(violation.constraint)) ||
      (violation?.code === '23505' && violation.constraint === 'aop_members_pkey')
    ) {
      throw new AopMemberRuleError();
    }
    throw error;
  }
}

/** Escapes LIKE wildcards so a search term always matches literally. */
function likeContains(term: string): string {
  return `%${term.replace(/[\\%_]/gu, (character) => `\\${character}`)}%`;
}

async function insertContacts(
  executor: SqlExecutor,
  contacts: readonly ClientContactRecord[],
): Promise<void> {
  for (const contact of contacts) {
    await executor.query(
      `INSERT INTO client_contacts (
         id, client_id, position, name, relationship, email, email_normalized,
         phone, phone_normalized, is_primary, created_at, updated_at, version
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        contact.id,
        contact.clientId,
        contact.position,
        contact.name,
        contact.relationship,
        contact.email,
        contact.emailNormalized,
        contact.phone,
        contact.phoneNormalized,
        contact.isPrimary,
        contact.createdAt,
        contact.updatedAt,
        contact.version,
      ],
    );
  }
}

export function createPostgresClientRepository(executor: SqlExecutor): ClientRepository {
  return {
    listSalesTaxRegistered: async (registration) => {
      const rows = await executor.query(
        `SELECT * FROM clients
         WHERE (CASE WHEN $1 = 'gst' THEN registered_for_gst ELSE registered_for_pst END)
         ORDER BY id`,
        [registration],
      );
      return rows.map(mapClient);
    },
    nextClientNumber: async () => {
      const rows = await executor.query("SELECT nextval('client_code_seq') AS value");
      const row = rows[0];
      if (row === undefined) {
        throw new Error('The client code sequence returned no value.');
      }
      return integer(row, 'value');
    },
    create: async (client, contacts) => {
      await guardIdentifiers(async () => {
        await executor.query(
          `INSERT INTO clients (
             id, client_code, client_type, legal_name, display_name, normalized_name,
             normalized_display_name, cnic_ciphertext, cnic_blind_index, cnic_masked,
             ntn_ciphertext, ntn_blind_index, ntn_masked, identifier_key_version, notes,
             assigned_manager_user_id, created_by, deleted_at, created_at, updated_at, version,
             parent_client_id, registered_for_gst, gst_registered_since, registered_for_pst,
             pst_registered_since, onboarded_on, onboarding_remarks, closed_on, closing_remarks
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17,
                   $18, $19, $20, $21, $22, $23::timestamptz IS NOT NULL, $23, $24::timestamptz IS NOT NULL, $24,
                   $25, $26, $27, $28)`,
          [
            client.id,
            client.clientCode,
            client.type,
            client.legalName,
            client.displayName,
            client.normalizedName,
            client.normalizedDisplayName,
            client.cnic?.ciphertext ?? null,
            client.cnic?.blindIndex ?? null,
            client.cnic?.masked ?? null,
            client.ntn?.ciphertext ?? null,
            client.ntn?.blindIndex ?? null,
            client.ntn?.masked ?? null,
            client.identifierKeyVersion,
            client.notes,
            client.assignedManagerUserId,
            client.createdBy,
            client.deletedAt,
            client.createdAt,
            client.updatedAt,
            client.version,
            client.parentClientId,
            client.salesTax.gstSince,
            client.salesTax.pstSince,
            client.onboardedOn,
            client.onboardingRemarks,
            client.closedOn,
            client.closingRemarks,
          ],
        );
      });
      await insertContacts(executor, contacts);
    },
    findById: async (id) => {
      const rows = await executor.query('SELECT * FROM clients WHERE id = $1', [id]);
      return rows[0] === undefined ? null : mapClient(rows[0]);
    },
    findByCode: async (clientCode) => {
      const rows = await executor.query('SELECT * FROM clients WHERE client_code = $1', [
        clientCode,
      ]);
      return rows[0] === undefined ? null : mapClient(rows[0]);
    },
    findByIds: async (ids) => {
      if (ids.length === 0) {
        return [];
      }
      const rows = await executor.query('SELECT * FROM clients WHERE id = ANY ($1::uuid[])', [ids]);
      return rows.map(mapClient);
    },
    listMembers: async (parentIds) => {
      if (parentIds.length === 0) {
        return [];
      }
      const rows = await executor.query(
        `SELECT * FROM clients
         WHERE parent_client_id = ANY ($1::uuid[])
         ORDER BY lower(display_name) COLLATE "C", id`,
        [parentIds],
      );
      return rows.map(mapClient);
    },
    lockForGrouping: async (ids) => {
      const rows = await executor.query(
        `SELECT * FROM clients
         WHERE id = ANY ($1::uuid[])
         ORDER BY id
         FOR UPDATE`,
        [[...new Set(ids)]],
      );
      return rows.map(mapClient);
    },
    listContacts: async (clientIds) => {
      if (clientIds.length === 0) {
        return [];
      }
      const rows = await executor.query(
        `SELECT * FROM client_contacts
         WHERE client_id = ANY ($1::uuid[])
         ORDER BY client_id, position`,
        [clientIds],
      );
      return rows.map(mapContact);
    },
    update: async (input) =>
      await guardIdentifiers(async () => {
        const changes = input.changes;
        const rows = await executor.query(
          `UPDATE clients
           SET legal_name = $3,
               display_name = $4,
               normalized_name = $5,
               normalized_display_name = $6,
               cnic_ciphertext = $7,
               cnic_blind_index = $8,
               cnic_masked = $9,
               ntn_ciphertext = $10,
               ntn_blind_index = $11,
               ntn_masked = $12,
               identifier_key_version = $13,
               notes = $14,
               assigned_manager_user_id = $15,
               updated_at = $16,
               parent_client_id = $17,
               registered_for_gst = $18::timestamptz IS NOT NULL,
               gst_registered_since = $18,
               registered_for_pst = $19::timestamptz IS NOT NULL,
               pst_registered_since = $19,
               onboarded_on = $20,
               onboarding_remarks = $21,
               version = version + 1
           WHERE id = $1 AND version = $2
           RETURNING *`,
          [
            input.id,
            input.expectedVersion,
            changes.legalName,
            changes.displayName,
            changes.normalizedName,
            changes.normalizedDisplayName,
            changes.cnic?.ciphertext ?? null,
            changes.cnic?.blindIndex ?? null,
            changes.cnic?.masked ?? null,
            changes.ntn?.ciphertext ?? null,
            changes.ntn?.blindIndex ?? null,
            changes.ntn?.masked ?? null,
            changes.identifierKeyVersion,
            changes.notes,
            changes.assignedManagerUserId,
            input.at,
            changes.parentClientId,
            changes.salesTax.gstSince,
            changes.salesTax.pstSince,
            changes.onboardedOn,
            changes.onboardingRemarks,
          ],
        );
        return rows[0] === undefined ? null : mapClient(rows[0]);
      }),
    replaceContacts: async (clientId, contacts) => {
      await executor.query('DELETE FROM client_contacts WHERE client_id = $1', [clientId]);
      await insertContacts(executor, contacts);
    },
    setArchived: async (input) => {
      const rows = await executor.query(
        `UPDATE clients
         SET deleted_at = $3, closed_on = $5::date, closing_remarks = $6,
             updated_at = $4, version = version + 1
         WHERE id = $1 AND version = $2
         RETURNING *`,
        [
          input.id,
          input.expectedVersion,
          input.archivedAt,
          input.at,
          input.closedOn,
          input.closingRemarks,
        ],
      );
      return rows[0] === undefined ? null : mapClient(rows[0]);
    },
    list: async (filter) => {
      const conditions: string[] = [];
      const parameters: unknown[] = [];
      const parameter = (value: unknown): string => {
        parameters.push(value);
        return `$${String(parameters.length)}`;
      };

      if (filter.state === 'active') {
        conditions.push('c.deleted_at IS NULL');
      } else if (filter.state === 'archived') {
        conditions.push('c.deleted_at IS NOT NULL');
      }
      if (filter.type !== null) {
        conditions.push(`c.client_type = ${parameter(filter.type)}`);
      }
      if (filter.registration === 'gst') {
        conditions.push('c.registered_for_gst');
      } else if (filter.registration === 'pst') {
        conditions.push('c.registered_for_pst');
      }
      if (filter.manager === 'unassigned') {
        conditions.push('c.assigned_manager_user_id IS NULL');
      } else if (filter.manager !== null) {
        conditions.push(`c.assigned_manager_user_id = ${parameter(filter.manager)}::uuid`);
      }
      if (filter.restrictToManagerUserId !== null) {
        conditions.push(
          `c.assigned_manager_user_id = ${parameter(filter.restrictToManagerUserId)}::uuid`,
        );
      }
      if (filter.groupClientId !== null) {
        const group = parameter(filter.groupClientId);
        conditions.push(`(c.id = ${group}::uuid OR c.parent_client_id = ${group}::uuid)`);
      }
      if (filter.grouping === 'eligible_parents') {
        conditions.push('c.parent_client_id IS NULL');
      } else if (filter.grouping === 'heads') {
        // A head with only hidden members is not a group to this user.
        const memberVisible =
          filter.restrictToManagerUserId === null
            ? ''
            : ` AND m.assigned_manager_user_id = ${parameter(filter.restrictToManagerUserId)}::uuid`;
        conditions.push(
          `EXISTS (SELECT 1 FROM clients m WHERE m.parent_client_id = c.id${memberVisible})`,
        );
      }
      if (filter.after !== null) {
        conditions.push(
          `(lower(c.display_name) COLLATE "C", c.id) > (${parameter(filter.after.sortKey)} COLLATE "C", ${parameter(filter.after.id)}::uuid)`,
        );
      }
      const search = filter.search;
      if (search !== null) {
        const alternatives = [`c.client_code LIKE ${parameter(likeContains(search.code))}`];
        if (search.name !== null) {
          const name = parameter(likeContains(search.name));
          alternatives.push(
            `c.normalized_name LIKE ${name}`,
            `c.normalized_display_name LIKE ${name}`,
          );
        }
        if (search.email !== null) {
          alternatives.push(
            `EXISTS (SELECT 1 FROM client_contacts e WHERE e.client_id = c.id AND e.email_normalized LIKE ${parameter(likeContains(search.email))})`,
          );
        }
        if (search.phone !== null) {
          alternatives.push(
            `EXISTS (SELECT 1 FROM client_contacts p WHERE p.client_id = c.id AND p.phone_normalized LIKE ${parameter(likeContains(search.phone))})`,
          );
        }
        if (search.identifierIndexes.length > 0) {
          const indexes = parameter(search.identifierIndexes);
          alternatives.push(
            `c.cnic_blind_index = ANY (${indexes}::text[])`,
            `c.ntn_blind_index = ANY (${indexes}::text[])`,
          );
        }
        conditions.push(`(${alternatives.join(' OR ')})`);
      }

      const where = conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`;
      const rows = await executor.query(
        `SELECT c.* FROM clients c
         ${where}
         ORDER BY lower(c.display_name) COLLATE "C", c.id
         LIMIT ${parameter(filter.limit + 1)}`,
        parameters,
      );
      return {
        clients: rows.slice(0, filter.limit).map(mapClient),
        hasMore: rows.length > filter.limit,
      };
    },
    listAopMembers: async (aopClientIds) => {
      if (aopClientIds.length === 0) {
        return [];
      }
      const rows = await executor.query(
        `SELECT * FROM aop_members
         WHERE aop_client_id = ANY ($1::uuid[])
         ORDER BY aop_client_id, member_client_id`,
        [aopClientIds],
      );
      return rows.map(mapAopMember);
    },
    listAopMemberships: async (memberClientIds) => {
      if (memberClientIds.length === 0) {
        return [];
      }
      const rows = await executor.query(
        `SELECT * FROM aop_members
         WHERE member_client_id = ANY ($1::uuid[])
         ORDER BY member_client_id, aop_client_id`,
        [memberClientIds],
      );
      return rows.map(mapAopMember);
    },
    replaceAopMembers: async (aopClientId, members) => {
      await guardIdentifiers(async () => {
        await executor.query('DELETE FROM aop_members WHERE aop_client_id = $1', [aopClientId]);
        for (const member of members) {
          await executor.query(
            `INSERT INTO aop_members (aop_client_id, member_client_id, share_basis_points, created_at)
             VALUES ($1, $2, $3, $4)`,
            [member.aopClientId, member.memberClientId, member.shareBasisPoints, member.createdAt],
          );
        }
      });
    },
    findDuplicateCandidates: async (query) => {
      const rows = await executor.query(
        `SELECT c.*,
                (c.cnic_blind_index = $1) AS match_cnic,
                (c.ntn_blind_index = $2) AS match_ntn,
                EXISTS (SELECT 1 FROM client_contacts e
                        WHERE e.client_id = c.id AND e.email_normalized = ANY ($3::text[])) AS match_email,
                EXISTS (SELECT 1 FROM client_contacts p
                        WHERE p.client_id = c.id AND p.phone_normalized = ANY ($4::text[])) AS match_phone,
                (c.normalized_name = $5 OR c.normalized_display_name = $5) AS match_name
         FROM clients c
         WHERE ($6::uuid IS NULL OR c.id <> $6::uuid)
           AND (
             c.cnic_blind_index = $1
             OR c.ntn_blind_index = $2
             OR c.normalized_name = $5
             OR c.normalized_display_name = $5
             OR EXISTS (SELECT 1 FROM client_contacts e
                        WHERE e.client_id = c.id AND e.email_normalized = ANY ($3::text[]))
             OR EXISTS (SELECT 1 FROM client_contacts p
                        WHERE p.client_id = c.id AND p.phone_normalized = ANY ($4::text[]))
           )
         ORDER BY lower(c.display_name) COLLATE "C", c.id
         LIMIT 50`,
        [
          query.cnicIndex,
          query.ntnIndex,
          query.emails,
          query.phones,
          query.normalizedName,
          query.excludeClientId,
        ],
      );
      return rows.map((row): DuplicateCandidate => {
        const reasons: DuplicateMatchReason[] = [];
        if (row['match_cnic'] === true) reasons.push('cnic');
        if (row['match_ntn'] === true) reasons.push('ntn');
        if (row['match_email'] === true) reasons.push('email');
        if (row['match_phone'] === true) reasons.push('phone');
        if (row['match_name'] === true) reasons.push('name');
        return { client: mapClient(row), reasons };
      });
    },
  };
}
