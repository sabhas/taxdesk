import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSqlExecutor, type SqlExecutor } from '@taxdesk/database';
import type { ClientListQuery } from '@taxdesk/shared';
import {
  DirectoryMigrationSource,
  runMigrations,
  createPostgresExecutor,
} from '@taxdesk/database/migrations';
import { bytesToBase64Url } from '../crypto/encoding.js';
import { createPasswordHasher } from '../crypto/password.js';
import { createSecretCipher } from '../crypto/cipher.js';
import { buildDependencies, type AppDependencies } from '../dependencies.js';
import { BootstrapService } from '../domain/auth/bootstrap-service.js';
import { matchesCaseFilter, type CaseQueryFilter } from '../domain/cases/types.js';
import { seedVerifiedDocumentsForCase } from '../testing/document-fixtures.js';
import {
  CASE_VIEWS,
  STARTER_WORKFLOW_DEFINITION,
  validateWorkflowDefinition,
  WorkflowDefinitionSchema,
} from '@taxdesk/shared';
import { INCOME_TAX_CATEGORY_ID } from './in-memory-cases.js';
import { applicationRoleConnectionString } from '../testing/database-roles.js';

const connectionString =
  process.env['TAXDESK_API_TEST_DATABASE_URL'] ??
  process.env['TAXDESK_MIGRATIONS_TEST_DATABASE_URL'];

function assertDisposable(url: string): void {
  const name = new URL(url).pathname.replace(/^\//u, '');
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to run against "${name}": the database name must end with "_test".`);
  }
}

const describeWithDatabase = connectionString === undefined ? describe.skip : describe;
const migrationsDirectory = fileURLToPath(
  new URL('../../../database/migrations/', import.meta.url),
);
const PASSWORD = 'correct horse battery staple';

describeWithDatabase('identity repositories against PostgreSQL', () => {
  let executor: SqlExecutor;
  // Owner connection for fixtures that replay migration DDL (TD-015).
  let ownerExecutor: SqlExecutor;
  let dependencies: AppDependencies;
  let clockNow: Date;

  beforeAll(async () => {
    assertDisposable(connectionString!);
    const migrations = createPostgresExecutor(connectionString!);
    await migrations.execute('DROP SCHEMA IF EXISTS public CASCADE');
    await migrations.execute('CREATE SCHEMA public');
    await runMigrations({
      executor: migrations,
      source: new DirectoryMigrationSource(migrationsDirectory),
    });
    const committed = (await readdir(migrationsDirectory)).filter((name) => name.endsWith('.sql'));
    expect(committed.length).toBeGreaterThan(0);
    await migrations.close();

    clockNow = new Date('2026-01-01T00:00:00.000Z');
    // TD-015: migrated as the owner above; the API runs as the application role.
    const applicationConnectionString = await applicationRoleConnectionString(connectionString!);
    ownerExecutor = createSqlExecutor(connectionString!, {
      requireTls: !/[?&]sslmode=disable/u.test(connectionString!),
      maxConnections: 1,
    });
    executor = createSqlExecutor(applicationConnectionString, {
      requireTls: !/[?&]sslmode=disable/u.test(applicationConnectionString),
    });
    dependencies = buildDependencies({
      executor,
      authConfig: {
        mfaEncryptionKey: bytesToBase64Url(new Uint8Array(32).fill(5)),
        turnstileSecretKey: undefined,
        turnstileSiteKey: undefined,
        allowedOrigins: [],
        appPublicUrl: 'https://taxdesk.test',
        clientDataEncryptionKey: bytesToBase64Url(new Uint8Array(32).fill(21)),
        clientIdentifierIndexKey: bytesToBase64Url(new Uint8Array(32).fill(23)),
      },
      clock: () => new Date(clockNow),
      passwordHasher: createPasswordHasher({
        version: 1,
        iterations: 1_000,
        saltBytes: 16,
        hashBytes: 32,
      }),
      cipher: createSecretCipher(bytesToBase64Url(new Uint8Array(32).fill(5))),
    });
  });

  afterAll(async () => {
    await executor.close();
    await ownerExecutor.close();
  });

  it('bootstraps, stores hashed credentials, and validates a session', async () => {
    const bootstrap = new BootstrapService({
      repositories: dependencies.repositories,
      unitOfWork: dependencies.unitOfWork,
      passwordHasher: dependencies.passwordHasher,
      tokenHasher: dependencies.tokenHasher,
      clock: dependencies.clock,
    });
    const result = await bootstrap.bootstrap({
      firmName: 'Database Firm',
      username: 'owner',
      displayName: 'Owner',
      password: PASSWORD,
    });

    const firm = await dependencies.repositories.firm.get();
    expect(firm?.id).toBe(result.firmId);
    expect(firm?.bootstrapCompletedAt).not.toBeNull();

    const user = await dependencies.repositories.users.findById(result.userId);
    expect(user?.passwordHash).toMatch(/^pbkdf2-sha256\$1\$/);

    const login = await dependencies.authService.login({
      username: 'owner',
      password: PASSWORD,
      requestId: 'db-login',
    });
    expect(login.status).toBe('mfa_enrollment_required');
    if (login.status !== 'mfa_enrollment_required') {
      throw new Error('Expected enrollment-required login.');
    }
    const actor = await dependencies.sessionService.validate(login.issued.token);
    expect(actor?.permissions).toContain('users.manage');
    expect(actor?.roles).toEqual(['administrator']);
  });

  it('enrolls MFA, consumes a recovery code once, and records audit events', async () => {
    const user = await dependencies.repositories.users.findByUsername('owner');
    if (user === null) {
      throw new Error('Bootstrap user missing.');
    }
    const session = await dependencies.sessionService.issue(user, {
      mfaVerified: false,
      requestId: 'db-mfa-session',
    });
    const actor = (await dependencies.sessionService.validate(session.token))!;

    const enrollment = await dependencies.mfaService.beginEnrollment(actor);
    const code = await dependencies.totp.generate(enrollment.secret, clockNow.getTime());
    const recovery = await dependencies.mfaService.confirmEnrollment(
      actor,
      code,
      'integration-mfa',
    );
    expect(recovery.recoveryCodes).toHaveLength(10);

    const refreshed = (await dependencies.sessionService.validate(session.token))!;
    expect(refreshed.mfaVerified).toBe(true);

    const challenge = await dependencies.authService.login({
      username: 'owner',
      password: PASSWORD,
      requestId: 'db-mfa-login',
    });
    expect(challenge.status).toBe('mfa_required');
    if (challenge.status !== 'mfa_required') {
      throw new Error('Expected an MFA challenge.');
    }
    const firstUse = await dependencies.authService.completeMfaRecovery({
      challengeToken: challenge.challengeToken,
      recoveryCode: recovery.recoveryCodes[0] ?? '',
      requestId: 'db-recovery-1',
    });
    expect(firstUse.token.length).toBeGreaterThan(20);

    const replay = await dependencies.authService.login({
      username: 'owner',
      password: PASSWORD,
      requestId: 'db-mfa-login-2',
    });
    if (replay.status !== 'mfa_required') {
      throw new Error('Expected an MFA challenge.');
    }
    await expect(
      dependencies.authService.completeMfaRecovery({
        challengeToken: replay.challengeToken,
        recoveryCode: recovery.recoveryCodes[0] ?? '',
        requestId: 'db-recovery-2',
      }),
    ).rejects.toMatchObject({ code: 'MFA_CODE_INVALID' });

    const audit = await dependencies.repositories.audit.list({ limit: 50, cursor: null });
    expect(audit.events.map((event) => event.action)).toEqual(
      expect.arrayContaining(['firm.bootstrapped', 'user.mfa_enabled', 'auth.login_succeeded']),
    );
  });

  it('invites, activates, updates with ETags, and revokes sessions on deactivation', async () => {
    const adminUser = await dependencies.repositories.users.findByUsername('owner');
    if (adminUser === null) {
      throw new Error('Admin missing.');
    }
    const adminSession = await dependencies.sessionService.issue(adminUser, {
      mfaVerified: true,
      requestId: 'db-admin-session',
    });
    const admin = (await dependencies.sessionService.validate(adminSession.token))!;

    const invitation = await dependencies.userService.inviteUser({
      actor: admin,
      invitation: {
        username: 'member',
        displayName: 'Member',
        role: 'manager',
      },
      requestId: 'db-invite',
      baseUrl: 'https://taxdesk.test',
    });
    const token = new URL(invitation.activationUrl).searchParams.get('token') ?? '';
    await dependencies.authService.activate({
      token,
      password: 'another correct horse battery',
      requestId: 'db-activate',
    });

    const member = await dependencies.repositories.users.findByUsername('member');
    expect(member?.status).toBe('active');
    const memberSession = await dependencies.sessionService.issue(member!, {
      mfaVerified: true,
      requestId: 'db-member-session',
    });
    const memberActor = (await dependencies.sessionService.validate(memberSession.token))!;

    const updated = await dependencies.userService.updateUser({
      actor: admin,
      userId: member!.id,
      update: { status: 'deactivated' },
      expectedVersion: member!.version,
      requestId: 'db-deactivate',
    });
    expect(updated.status).toBe('deactivated');
    expect(await dependencies.sessionService.validate(memberSession.token)).toBeNull();
    expect(memberActor.userId).toBe(member!.id);
  });

  describe('client repositories', () => {
    async function ownerActor() {
      const owner = await dependencies.repositories.users.findByUsername('owner');
      const session = await dependencies.sessionService.issue(owner!, {
        mfaVerified: true,
        requestId: 'db-client-session',
      });
      return (await dependencies.sessionService.validate(session.token))!;
    }

    function tick(): void {
      clockNow = new Date(clockNow.getTime() + 1_000);
    }

    it('creates clients with sequence codes and protected identifiers', async () => {
      const actor = await ownerActor();
      const service = dependencies.clientService;
      const first = await service.createClient({
        actor,
        requestId: 'db-client-1',
        request: {
          type: 'individual',
          legalName: 'Database Individual',
          cnic: '35202-1234567-1',
          contacts: [
            { name: 'Self', email: 'db.one@example.test', phone: '0300 1112223', isPrimary: true },
          ],
          notes: 'Synthetic.',
          assignedManagerUserId: actor.userId,
        },
      });
      tick();
      const second = await service.createClient({
        actor,
        requestId: 'db-client-2',
        request: {
          type: 'company',
          legalName: 'Database Traders (Pvt.) Ltd.',
          ntn: '7654321-0',
          contacts: [{ name: 'Accounts', email: 'db.accounts@example.test', isPrimary: true }],
          assignedManagerUserId: null,
        },
      });
      expect(first.clientCode).toMatch(/^CL-\d{5}$/u);
      expect(Number(second.clientCode.slice(3))).toBe(Number(first.clientCode.slice(3)) + 1);
      expect(first.cnicMasked).toBe('•••••-••••567-1');

      const rows = await executor.query(
        'SELECT cnic_ciphertext, cnic_blind_index, cnic_masked FROM clients WHERE id = $1',
        [first.id],
      );
      const stored = JSON.stringify(rows);
      expect(stored).not.toContain('3520212345671');
      expect(stored).not.toContain('35202-1234567-1');
      const audit = await executor.query(
        "SELECT metadata FROM audit_events WHERE entity_type = 'client'",
      );
      expect(JSON.stringify(audit)).not.toContain('3520212345671');
    });

    it('enforces deployment-wide identifier uniqueness in the database', async () => {
      const actor = await ownerActor();
      await expect(
        dependencies.clientService.createClient({
          actor,
          requestId: 'db-client-dup',
          request: {
            type: 'individual',
            legalName: 'Someone Else',
            cnic: '3520212345671',
            contacts: [],
            assignedManagerUserId: null,
          },
        }),
      ).rejects.toMatchObject({ code: 'CLIENT_IDENTIFIER_EXISTS' });

      // The unique index itself rejects a racing insert that skipped the pre-check.
      const existing = await executor.query(
        'SELECT cnic_blind_index FROM clients WHERE cnic_blind_index IS NOT NULL LIMIT 1',
      );
      await expect(
        executor.query(
          `INSERT INTO clients (id, client_code, client_type, legal_name, display_name,
             normalized_name, normalized_display_name, cnic_ciphertext, cnic_blind_index,
             cnic_masked, identifier_key_version, created_at, updated_at, version, onboarded_on)
           VALUES (gen_random_uuid(), 'CL-99999', 'individual', 'Race', 'Race', 'race', 'race',
             'v1.x.y', $1, '•••••-••••567-1', 1, now(), now(), 1, '2026-01-01')`,
          [existing[0]?.['cnic_blind_index']],
        ),
      ).rejects.toMatchObject({ code: '23505' });
    });

    it('searches, filters, and pages with real SQL', async () => {
      const actor = await ownerActor();
      const service = dependencies.clientService;
      const names = async (q: Partial<ClientListQuery>) =>
        (await service.listClients(actor, { state: 'active', limit: 25, ...q })).clients.map(
          (client) => client.legalName,
        );

      expect(await names({ q: 'database traders ltd' })).toEqual(['Database Traders (Pvt.) Ltd.']);
      expect(await names({ q: '+92 300 1112223' })).toEqual(['Database Individual']);
      expect(await names({ q: 'DB.ACCOUNTS@' })).toEqual(['Database Traders (Pvt.) Ltd.']);
      expect(await names({ q: '35202-1234567-1' })).toEqual(['Database Individual']);
      expect(await names({ q: '35202-12345' })).toEqual([]);
      expect(await names({ q: '%' })).toEqual([]);
      expect(await names({ type: 'company' })).toEqual(['Database Traders (Pvt.) Ltd.']);
      expect(await names({ manager: 'unassigned' })).toEqual(['Database Traders (Pvt.) Ltd.']);

      const firstPage = await service.listClients(actor, { state: 'active', limit: 1 });
      expect(firstPage.nextCursor).not.toBeNull();
      const secondPage = await service.listClients(actor, {
        state: 'active',
        limit: 1,
        cursor: firstPage.nextCursor!,
      });
      expect([...firstPage.clients, ...secondPage.clients].map((c) => c.legalName)).toEqual([
        'Database Individual',
        'Database Traders (Pvt.) Ltd.',
      ]);
      expect(secondPage.nextCursor).toBeNull();
    });

    it('detects duplicate warnings and updates optimistically', async () => {
      const actor = await ownerActor();
      const service = dependencies.clientService;
      const preview = await service.checkDuplicates({
        type: 'individual',
        legalName: 'Mr. Database Individual',
        cnic: '42101-7654321-9',
        contacts: [{ name: 'Other', email: 'DB.ONE@example.test', isPrimary: false }],
        assignedManagerUserId: null,
      });
      expect(preview.blocking).toEqual([]);
      expect(preview.warnings[0]?.reasons).toEqual(['email', 'name']);

      const [client] = (await service.listClients(actor, { state: 'active', limit: 1 })).clients;
      tick();
      const updated = await service.updateClient({
        actor,
        clientId: client!.id,
        expectedVersion: 1,
        requestId: 'db-client-update',
        request: {
          type: 'individual',
          legalName: 'Database Individual',
          contacts: [{ name: 'Self', email: 'db.one@example.test', isPrimary: true }],
          notes: 'Changed.',
          assignedManagerUserId: actor.userId,
        },
      });
      expect(updated.version).toBe(2);
      expect(updated.contacts).toHaveLength(1);
      await expect(
        service.updateClient({
          actor,
          clientId: client!.id,
          expectedVersion: 1,
          requestId: 'db-client-stale',
          request: {
            type: 'individual',
            legalName: 'Stale',
            contacts: [],
            notes: '',
            assignedManagerUserId: null,
          },
        }),
      ).rejects.toMatchObject({ status: 412 });

      tick();
      const archived = await service.closeClient({
        actor,
        clientId: client!.id,
        request: { closedOn: '2026-01-01', closingRemarks: 'Client left the firm.' },
        expectedVersion: 2,
        requestId: 'db-client-archive',
      });
      expect(archived.state).toBe('archived');
      const activity = await service.listActivity({
        actor,
        clientId: client!.id,
        limit: 10,
        cursor: null,
      });
      expect(activity.events.map((event) => event.action)).toEqual([
        'client.archived',
        'client.updated',
        'client.created',
      ]);
      expect(activity.events[1]?.changedFields).toEqual(['contacts', 'notes']);
    });

    it('keeps client audit events append-only', async () => {
      await expect(
        executor.query("UPDATE audit_events SET action = 'x.y' WHERE entity_type = 'client'"),
      ).rejects.toThrow();
    });

    describe('client groups (TD-207)', () => {
      let groupSequence = 0;

      async function groupClient(parentClientId: string | null = null) {
        const actor = await ownerActor();
        groupSequence += 1;
        tick();
        return await dependencies.clientService.createClient({
          actor,
          requestId: `db-group-${String(groupSequence)}`,
          request: {
            type: 'individual',
            legalName: `Group Person ${String(groupSequence)}`,
            cnic: `61101-${String(5_000_000 + groupSequence)}-3`,
            contacts: [],
            assignedManagerUserId: null,
            parentClientId,
          },
        });
      }

      async function setParent(clientId: string, parentClientId: string | null) {
        const actor = await ownerActor();
        const current = await dependencies.clientService.getClient(actor, clientId);
        return await dependencies.clientService.updateClient({
          actor,
          clientId,
          expectedVersion: current.version,
          requestId: `db-group-edit-${clientId}`,
          request: {
            type: 'individual',
            legalName: current.legalName,
            contacts: [],
            notes: current.notes,
            assignedManagerUserId: null,
            parentClientId,
          },
        });
      }

      it('links members, filters by group in SQL, and records codes only', async () => {
        const actor = await ownerActor();
        const head = await groupClient();
        const member = await groupClient(head.id);
        await groupClient();
        expect(member.parentClient?.id).toBe(head.id);

        const group = await dependencies.clientService.listClients(actor, {
          state: 'all',
          limit: 25,
          group: head.id,
        });
        expect(group.clients.map((client) => client.id).sort()).toEqual(
          [head.id, member.id].sort(),
        );
        expect(group.clients.find((client) => client.id === head.id)?.memberCount).toBe(1);

        const heads = await dependencies.clientService.listClients(actor, {
          state: 'all',
          limit: 100,
          grouping: 'heads',
        });
        expect(heads.clients.map((client) => client.id)).toContain(head.id);
        expect(heads.clients.map((client) => client.id)).not.toContain(member.id);

        const audit = await executor.query(
          "SELECT metadata FROM audit_events WHERE action = 'client.group_changed' AND entity_id = $1",
          [member.id],
        );
        expect(audit.map((row) => row['metadata'])).toEqual([
          { clientCode: member.clientCode, previousParentCode: null, parentCode: head.clientCode },
        ]);
      });

      it('rejects self links and two-level chains in the database itself', async () => {
        const head = await groupClient();
        const member = await groupClient(head.id);
        const other = await groupClient();

        await expect(
          executor.query('UPDATE clients SET parent_client_id = id WHERE id = $1', [other.id]),
        ).rejects.toMatchObject({ code: '23514' });
        // A member cannot become a parent.
        await expect(
          executor.query('UPDATE clients SET parent_client_id = $2 WHERE id = $1', [
            other.id,
            member.id,
          ]),
        ).rejects.toMatchObject({ code: '23514' });
        // A head cannot be given a parent.
        await expect(
          executor.query('UPDATE clients SET parent_client_id = $2 WHERE id = $1', [
            head.id,
            other.id,
          ]),
        ).rejects.toMatchObject({ code: '23514' });
        // Unrelated edits of a member keep passing the trigger.
        await executor.query("UPDATE clients SET notes = 'unrelated' WHERE id = $1", [member.id]);

        await expect(setParent(head.id, other.id)).rejects.toMatchObject({
          status: 409,
          code: 'CLIENT_GROUP_INVALID',
        });
      });

      it('lets only one of two concurrent changes that would chain groups win', async () => {
        for (let round = 0; round < 5; round += 1) {
          const a = await groupClient();
          const b = await groupClient();
          const c = await groupClient();
          tick();
          // b under a, and c under b, are each valid alone; together they chain.
          const results = await Promise.allSettled([setParent(b.id, a.id), setParent(c.id, b.id)]);
          expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
          const rejected = results.find((result) => result.status === 'rejected');
          expect(rejected?.status === 'rejected' ? rejected.reason : null).toMatchObject({
            status: 409,
            code: 'CLIENT_GROUP_INVALID',
          });
          const rows = await executor.query(
            `SELECT count(*)::int AS n FROM clients m JOIN clients p ON p.id = m.parent_client_id
             WHERE p.parent_client_id IS NOT NULL`,
          );
          expect(rows[0]?.['n']).toBe(0);
        }
      });

      it('totals finalized group invoices in SQL', async () => {
        const totals = await dependencies.repositories.invoices.finalizedTotals([
          '0198a000-0000-7000-8000-00000000fff1',
        ]);
        expect(totals).toEqual({
          invoiceCount: 0,
          invoicedMinor: 0,
          paidMinor: 0,
          outstandingMinor: 0,
        });
      });
    });

    describe('client types and AOP members (TD-208)', () => {
      let aopSequence = 0;

      async function newClient(type: 'individual' | 'aop' | 'company') {
        const actor = await ownerActor();
        aopSequence += 1;
        tick();
        const shared = { contacts: [], assignedManagerUserId: null };
        const request =
          type === 'individual'
            ? {
                type,
                legalName: `AOP Person ${String(aopSequence)}`,
                cnic: `61101-${String(6_000_000 + aopSequence)}-4`,
                ...shared,
              }
            : {
                type,
                legalName: `AOP Entity ${String(aopSequence)}`,
                ntn: String(4_000_000 + aopSequence),
                ...shared,
              };
        return await dependencies.clientService.createClient({
          actor,
          requestId: `db-aop-${String(aopSequence)}`,
          request,
        });
      }

      async function setMembers(
        aopId: string,
        members: { clientId: string; shareBasisPoints: number | null }[],
      ) {
        const actor = await ownerActor();
        const current = await dependencies.clientService.getClient(actor, aopId);
        tick();
        return await dependencies.clientService.updateClient({
          actor,
          clientId: aopId,
          expectedVersion: current.version,
          requestId: `db-aop-edit-${aopId}`,
          request: {
            type: 'aop',
            legalName: current.legalName,
            contacts: [],
            notes: current.notes,
            assignedManagerUserId: null,
            members,
          },
        });
      }

      it('accepts the three types and lets only an individual carry a CNIC', async () => {
        const company = await newClient('company');
        const aop = await newClient('aop');
        await expect(
          executor.query("UPDATE clients SET client_type = 'business' WHERE id = $1", [company.id]),
        ).rejects.toMatchObject({ code: '23514' });
        const individual = await executor.query(
          'SELECT cnic_ciphertext, cnic_blind_index, cnic_masked FROM clients WHERE cnic_ciphertext IS NOT NULL LIMIT 1',
        );
        for (const id of [company.id, aop.id]) {
          await expect(
            executor.query(
              'UPDATE clients SET cnic_ciphertext = $2, cnic_blind_index = $3, cnic_masked = $4 WHERE id = $1',
              [
                id,
                individual[0]?.['cnic_ciphertext'],
                'f'.repeat(64),
                individual[0]?.['cnic_masked'],
              ],
            ),
          ).rejects.toMatchObject({ code: '23514' });
        }
      });

      it('refuses migration 0015 while a business client exists', async () => {
        const migration = await readFile(
          join(migrationsDirectory, '0015_client_types_and_aop_members.sql'),
          'utf8',
        );
        const guard = /DO \$\$[\s\S]*?\$\$;/u.exec(migration)?.[0];
        expect(guard).toContain('without business clients');
        // With no business client the guard passes.
        await executor.query(guard!);
        const company = await newClient('company');
        const rolledBack = new Error('roll back');
        await expect(
          ownerExecutor.transaction(async (transaction) => {
            // Recreate the pre-0015 state inside a transaction that is rolled back.
            await transaction.query(
              'ALTER TABLE clients DROP CONSTRAINT clients_client_type_check',
            );
            await transaction.query("UPDATE clients SET client_type = 'business' WHERE id = $1", [
              company.id,
            ]);
            await expect(transaction.query(guard!)).rejects.toThrow(
              /needs a database without business clients/u,
            );
            throw rolledBack;
          }),
        ).rejects.toBe(rolledBack);
        const rows = await executor.query('SELECT client_type FROM clients WHERE id = $1', [
          company.id,
        ]);
        expect(rows[0]?.['client_type']).toBe('company');
      });

      it('stores members with shares and records codes only', async () => {
        const aop = await newClient('aop');
        const first = await newClient('individual');
        const second = await newClient('individual');
        const saved = await setMembers(aop.id, [
          { clientId: first.id, shareBasisPoints: 6000 },
          { clientId: second.id, shareBasisPoints: null },
        ]);
        expect(saved.aopMembers.map((member) => [member.id, member.shareBasisPoints])).toEqual(
          expect.arrayContaining([
            [first.id, 6000],
            [second.id, null],
          ]),
        );
        const actor = await ownerActor();
        const member = await dependencies.clientService.getClient(actor, first.id);
        expect(member.aopMemberships.map((link) => link.id)).toEqual([aop.id]);

        const rows = await executor.query(
          'SELECT member_client_id, share_basis_points FROM aop_members WHERE aop_client_id = $1 ORDER BY share_basis_points NULLS LAST',
          [aop.id],
        );
        expect(rows).toEqual([
          { member_client_id: first.id, share_basis_points: 6000 },
          { member_client_id: second.id, share_basis_points: null },
        ]);
        const audit = await executor.query(
          "SELECT metadata FROM audit_events WHERE action = 'client.aop_members_changed' AND entity_id = $1",
          [aop.id],
        );
        expect(audit).toHaveLength(1);
        expect(audit[0]?.['metadata']).toMatchObject({
          clientCode: aop.clientCode,
          addedCodes: `${first.clientCode},${second.clientCode}`,
          addedShares: '6000,',
        });
        expect(JSON.stringify(audit)).not.toContain('AOP Person');
      });

      it('guards member types, the pair, the share range, and self links in the database', async () => {
        const aop = await newClient('aop');
        const company = await newClient('company');
        const person = await newClient('individual');
        const insert = async (aopId: string, memberId: string, share: number | null = null) =>
          await executor.query(
            `INSERT INTO aop_members (aop_client_id, member_client_id, share_basis_points, created_at)
             VALUES ($1, $2, $3, now())`,
            [aopId, memberId, share],
          );
        await expect(insert(company.id, person.id)).rejects.toMatchObject({ code: '23514' });
        await expect(insert(aop.id, company.id)).rejects.toMatchObject({ code: '23514' });
        await expect(insert(aop.id, aop.id)).rejects.toMatchObject({ code: '23514' });
        await expect(insert(aop.id, person.id, 0)).rejects.toMatchObject({ code: '23514' });
        await expect(insert(aop.id, person.id, 10_001)).rejects.toMatchObject({ code: '23514' });
        await insert(aop.id, person.id, 10_000);
        await expect(insert(aop.id, person.id)).rejects.toMatchObject({ code: '23505' });
        // The repository maps a database rejection to the API's conflict.
        await expect(
          dependencies.repositories.clients.replaceAopMembers(company.id, [
            {
              aopClientId: company.id,
              memberClientId: person.id,
              shareBasisPoints: null,
              createdAt: new Date().toISOString(),
            },
          ]),
        ).rejects.toMatchObject({ name: 'AopMemberRuleError' });
      });

      it('waits for a concurrent archive and then refuses the archived member', async () => {
        const aop = await newClient('aop');
        const person = await newClient('individual');
        let addition: Promise<unknown> | null = null;
        await executor.transaction(async (transaction) => {
          // The archive holds the member's row lock until this transaction commits.
          await transaction.query(
            'UPDATE clients SET deleted_at = now(), version = version + 1 WHERE id = $1',
            [person.id],
          );
          addition = setMembers(aop.id, [{ clientId: person.id, shareBasisPoints: null }]);
          // Give the addition time to pass its pre-check and block on the member's lock.
          await new Promise((resolve) => setTimeout(resolve, 300));
        });
        await expect(addition).rejects.toMatchObject({
          status: 409,
          code: 'CLIENT_AOP_MEMBERS_INVALID',
        });
        const rows = await executor.query('SELECT 1 FROM aop_members WHERE aop_client_id = $1', [
          aop.id,
        ]);
        expect(rows).toEqual([]);
      });

      it('lets only one of two concurrent member edits at the same version win', async () => {
        for (let round = 0; round < 3; round += 1) {
          const aop = await newClient('aop');
          const first = await newClient('individual');
          const second = await newClient('individual');
          const actor = await ownerActor();
          tick();
          const edit = (memberId: string) =>
            dependencies.clientService.updateClient({
              actor,
              clientId: aop.id,
              expectedVersion: aop.version,
              requestId: `db-aop-race-${memberId}`,
              request: {
                type: 'aop',
                legalName: aop.legalName,
                contacts: [],
                notes: aop.notes,
                assignedManagerUserId: null,
                members: [{ clientId: memberId, shareBasisPoints: null }],
              },
            });
          const results = await Promise.allSettled([edit(first.id), edit(second.id)]);
          const won = results.flatMap((result) =>
            result.status === 'fulfilled' ? [result.value] : [],
          );
          expect(won).toHaveLength(1);
          const lost = results.find((result) => result.status === 'rejected');
          expect(lost?.status === 'rejected' ? lost.reason : null).toMatchObject({ status: 412 });
          const rows = await executor.query(
            'SELECT member_client_id FROM aop_members WHERE aop_client_id = $1',
            [aop.id],
          );
          expect(rows.map((row) => row['member_client_id'])).toEqual(
            won[0]?.aopMembers.map((member) => member.id),
          );
          const events = await executor.query(
            "SELECT 1 FROM audit_events WHERE action = 'client.aop_members_changed' AND entity_id = $1",
            [aop.id],
          );
          expect(events).toHaveLength(1);
        }
      });
    });

    describe('onboarding details and closing (TD-209)', () => {
      let sequence = 0;

      async function newIndividual(onboardedOn?: string) {
        const actor = await ownerActor();
        sequence += 1;
        tick();
        return await dependencies.clientService.createClient({
          actor,
          requestId: `db-close-${String(sequence)}`,
          request: {
            type: 'individual',
            legalName: `Closing Person ${String(sequence)}`,
            cnic: `71101-${String(7_000_000 + sequence)}-4`,
            contacts: [],
            assignedManagerUserId: null,
            ...(onboardedOn === undefined ? {} : { onboardedOn }),
          },
        });
      }

      it('stores the onboarding date and remarks and reads them back', async () => {
        const actor = await ownerActor();
        sequence += 1;
        tick();
        const created = await dependencies.clientService.createClient({
          actor,
          requestId: 'db-onboard',
          request: {
            type: 'individual',
            legalName: 'Onboarded Person',
            cnic: '71101-7999999-4',
            contacts: [],
            assignedManagerUserId: null,
            onboardedOn: '2025-11-03',
            onboardingRemarks: 'Referred by an existing client.',
          },
        });
        const read = await dependencies.clientService.getClient(actor, created.id);
        expect(read.onboardedOn).toBe('2025-11-03');
        expect(read.onboardingRemarks).toBe('Referred by an existing client.');
        const today = await newIndividual();
        expect(today.onboardedOn).toBe('2026-01-01');
      });

      it('closes with a date and remarks, then reopens and clears them', async () => {
        const actor = await ownerActor();
        const client = await newIndividual('2025-05-01');
        tick();
        const closed = await dependencies.clientService.closeClient({
          actor,
          clientId: client.id,
          request: { closedOn: '2025-12-31', closingRemarks: 'Wound up the business.' },
          expectedVersion: client.version,
          requestId: 'db-close',
        });
        expect(closed).toMatchObject({
          state: 'archived',
          closedOn: '2025-12-31',
          closingRemarks: 'Wound up the business.',
        });
        const [row] = await executor.query(
          'SELECT closed_on::text AS closed_on, closing_remarks FROM clients WHERE id = $1',
          [client.id],
        );
        expect(row).toMatchObject({ closed_on: '2025-12-31' });
        tick();
        const reopened = await dependencies.clientService.reopenClient({
          actor,
          clientId: client.id,
          request: { remarks: 'The client came back.' },
          expectedVersion: closed.version,
          requestId: 'db-reopen',
        });
        expect(reopened).toMatchObject({ state: 'active', closedOn: null, closingRemarks: null });
      });

      it('backfills the onboarding date from the creation date in the firm timezone (migration 0019)', async () => {
        const migration = await readFile(
          join(migrationsDirectory, '0019_client_onboarding_and_closing.sql'),
          'utf8',
        );
        const client = await newIndividual('2025-05-01');
        const archivedBefore = await newIndividual('2025-05-01');
        const rolledBack = new Error('roll back');
        await expect(
          ownerExecutor.transaction(async (transaction) => {
            // Recreate the pre-0019 state, then run the migration itself.
            await transaction.query(
              `ALTER TABLE clients DROP COLUMN onboarded_on, DROP COLUMN onboarding_remarks,
                 DROP COLUMN closed_on, DROP COLUMN closing_remarks`,
            );
            // 20:00 UTC on 31 December is already 1 January in Asia/Karachi.
            await transaction.query(
              "UPDATE clients SET created_at = '2025-12-31T20:00:00Z' WHERE id = $1",
              [client.id],
            );
            await transaction.query('UPDATE clients SET deleted_at = now() WHERE id = $1', [
              archivedBefore.id,
            ]);
            await transaction.query(migration);
            const [row] = await transaction.query(
              'SELECT onboarded_on::text AS onboarded_on, onboarding_remarks FROM clients WHERE id = $1',
              [client.id],
            );
            expect(row).toMatchObject({ onboarded_on: '2026-01-01', onboarding_remarks: '' });
            const [old] = await transaction.query(
              'SELECT closed_on, closing_remarks FROM clients WHERE id = $1',
              [archivedBefore.id],
            );
            expect(old).toMatchObject({ closed_on: null, closing_remarks: null });
            throw rolledBack;
          }),
        ).rejects.toBe(rolledBack);
        const [after] = await executor.query(
          'SELECT onboarded_on::text AS onboarded_on FROM clients WHERE id = $1',
          [client.id],
        );
        expect(after?.['onboarded_on']).toBe('2025-05-01');
      });

      it('lets the database reject closing details that break an invariant', async () => {
        const client = await newIndividual('2025-05-01');
        // Closing details on an active client.
        await expect(
          executor.query(
            "UPDATE clients SET closed_on = '2025-06-01', closing_remarks = 'x' WHERE id = $1",
            [client.id],
          ),
        ).rejects.toMatchObject({ code: '23514' });
        // A date without remarks, and remarks without a date.
        await expect(
          executor.query(
            "UPDATE clients SET deleted_at = now(), closed_on = '2025-06-01' WHERE id = $1",
            [client.id],
          ),
        ).rejects.toMatchObject({ code: '23514' });
        // Closed before onboarded.
        await expect(
          executor.query(
            "UPDATE clients SET deleted_at = now(), closed_on = '2025-04-30', closing_remarks = 'Left.' WHERE id = $1",
            [client.id],
          ),
        ).rejects.toMatchObject({ code: '23514' });
        // Blank remarks.
        await expect(
          executor.query(
            "UPDATE clients SET deleted_at = now(), closed_on = '2025-06-01', closing_remarks = '   ' WHERE id = $1",
            [client.id],
          ),
        ).rejects.toMatchObject({ code: '23514' });
        // A client archived before the feature has no closing details, and that is allowed.
        await executor.query('UPDATE clients SET deleted_at = now() WHERE id = $1', [client.id]);
      });
    });
  });

  describe('tax-case workflow repositories', () => {
    function tick(): void {
      clockNow = new Date(clockNow.getTime() + 1_000);
    }

    async function actorFor(username: string) {
      const user = await dependencies.repositories.users.findByUsername(username);
      const session = await dependencies.sessionService.issue(user!, {
        mfaVerified: true,
        requestId: `db-case-session-${username}`,
      });
      return (await dependencies.sessionService.validate(session.token))!;
    }

    async function fixture() {
      const owner = await actorFor('owner');
      if ((await dependencies.repositories.users.findByUsername('db-reviewer')) === null) {
        const reviewer = await dependencies.repositories.users.create({
          id: '0198a000-0000-7000-8000-0000000000aa',
          username: 'db-reviewer',
          displayName: 'Database Reviewer',
          passwordHash: await dependencies.passwordHasher.hash(PASSWORD),
          passwordHashVersion: 1,
          status: 'active',
          createdAt: clockNow.toISOString(),
        });
        await dependencies.repositories.roles.replaceRoles({
          userId: reviewer.id,
          roleKeys: ['consultant'],
          assignedAt: clockNow.toISOString(),
          assignedBy: null,
        });
      }
      const reviewer = await actorFor('db-reviewer');
      tick();
      const template = await dependencies.workflowTemplateService.create({
        actor: owner,
        requestId: 'db-template',
        request: {
          name: `Database workflow ${String(clockNow.getTime())}`,
          description: '',
          definition: STARTER_WORKFLOW_DEFINITION,
        },
      });
      tick();
      const version = await dependencies.workflowTemplateService.publish({
        actor: owner,
        templateId: template.id,
        versionId: template.draft!.id,
        expectedVersion: 1,
        requestId: 'db-publish',
      });
      tick();
      const service = await dependencies.serviceTypeService.create({
        actor: owner,
        requestId: 'db-service',
        request: {
          name: `Database service ${String(clockNow.getTime())}`,
          description: '',
          defaultFeeMinor: 2_500_000,
          defaultDeadlineOffsetDays: 30,
          duplicateCasePolicy: 'block',
          categoryId: INCOME_TAX_CATEGORY_ID,
          workflowTemplateId: template.id,
        },
      });
      tick();
      const client = await dependencies.clientService.createClient({
        actor: owner,
        requestId: 'db-case-client',
        request: {
          type: 'company',
          legalName: `Database Case Client ${String(clockNow.getTime())}`,
          ntn: String(1_000_000 + (clockNow.getTime() % 8_000_000)).slice(0, 7),
          contacts: [],
          assignedManagerUserId: owner.userId,
        },
      });
      return { owner, reviewer, version, service, client };
    }

    async function openCase(
      f: Awaited<ReturnType<typeof fixture>>,
      taxYear: number,
      dueDate = '2026-09-30',
    ) {
      tick();
      return await dependencies.caseService.createCase({
        actor: f.owner,
        requestId: `db-case-${String(taxYear)}`,
        request: {
          clientId: f.client.id,
          serviceTypeId: f.service.id,
          taxYear,
          dueDate,
          primaryConsultantUserId: f.owner.userId,
          reviewerUserId: f.reviewer.userId,
          notes: '',
        },
      });
    }

    it('runs a case from creation through completion and archive', async () => {
      const f = await fixture();
      let taxCase = await openCase(f, 2026);
      expect(taxCase.caseCode).toMatch(/^TC-\d{5}$/u);
      expect(taxCase.dueDate).toBe('2026-09-30');
      expect(taxCase.checklist).toHaveLength(4);
      // Epic 4: document-typed required items need a verified linked document.
      await seedVerifiedDocumentsForCase(
        { now: () => clockNow, repositories: dependencies.repositories },
        taxCase,
        f.owner.userId,
      );

      for (const item of taxCase.checklist.filter((entry) => entry.required)) {
        tick();
        taxCase = await dependencies.caseService.checklistAction({
          actor: f.owner,
          caseId: taxCase.id,
          itemId: item.id,
          action: 'complete',
          comment: '',
          expectedVersion: 1,
          requestId: 'db-complete',
        });
        if (item.reviewRequired) {
          tick();
          taxCase = await dependencies.caseService.checklistAction({
            actor: f.reviewer,
            caseId: taxCase.id,
            itemId: item.id,
            action: 'verify',
            comment: 'Checked',
            expectedVersion: 2,
            requestId: 'db-verify',
          });
        }
      }
      expect(taxCase.checklistProgress.requiredOutstanding).toBe(0);
      for (const toStatus of [
        'collecting_documents',
        'in_preparation',
        'in_review',
        'filed',
        'completed',
      ]) {
        tick();
        taxCase = await dependencies.caseService.transitionCase({
          actor: f.reviewer,
          caseId: taxCase.id,
          request: { toStatus, note: '' },
          expectedVersion: taxCase.version,
          requestId: `db-move-${toStatus}`,
        });
      }
      tick();
      const archived = await dependencies.caseService.archiveCase({
        actor: f.owner,
        caseId: taxCase.id,
        expectedVersion: taxCase.version,
        requestId: 'db-archive',
      });
      expect(archived.state).toBe('archived');
      const history = await dependencies.caseService.statusHistory(f.owner, taxCase.id);
      expect(history.entries.map((entry) => entry.to.key)).toEqual([
        'intake',
        'collecting_documents',
        'in_preparation',
        'in_review',
        'filed',
        'completed',
      ]);
      await expect(
        executor.query("UPDATE tax_cases SET notes = 'x' WHERE id = $1", [taxCase.id]),
      ).rejects.toThrow(/read-only/u);
    });

    it('refuses to close a client with an open case and closes once it is finished (TD-209)', async () => {
      const f = await fixture();
      const taxCase = await openCase(f, 2024);
      expect(await dependencies.repositories.cases.countOpenForClient(f.client.id)).toBe(1);
      tick();
      await expect(
        dependencies.clientService.closeClient({
          actor: f.owner,
          clientId: f.client.id,
          request: { closedOn: '2026-01-01', closingRemarks: 'Client left the firm.' },
          expectedVersion: f.client.version,
          requestId: 'db-close-blocked',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'CLIENT_HAS_OPEN_CASES' });
      const stillActive = await dependencies.clientService.getClient(f.owner, f.client.id);
      expect(stillActive.state).toBe('active');

      // A cancelled case is not open; the client can now be closed.
      tick();
      await dependencies.caseService.transitionCase({
        actor: f.owner,
        caseId: taxCase.id,
        request: { toStatus: 'cancelled', note: '' },
        expectedVersion: taxCase.version,
        requestId: 'db-close-cancel',
      });
      expect(await dependencies.repositories.cases.countOpenForClient(f.client.id)).toBe(0);
      tick();
      const closed = await dependencies.clientService.closeClient({
        actor: f.owner,
        clientId: f.client.id,
        request: { closedOn: '2026-01-01', closingRemarks: 'Client left the firm.' },
        expectedVersion: f.client.version,
        requestId: 'db-close-ok',
      });
      expect(closed.state).toBe('archived');
    });

    it('never leaves an open case on a closed client when a close races a new case (TD-209)', async () => {
      for (let round = 0; round < 3; round += 1) {
        const f = await fixture();
        tick();
        const [closed, opened] = await Promise.allSettled([
          dependencies.clientService.closeClient({
            actor: f.owner,
            clientId: f.client.id,
            request: { closedOn: '2026-01-01', closingRemarks: 'Client left the firm.' },
            expectedVersion: f.client.version,
            requestId: `db-race-close-${String(round)}`,
          }),
          openCase(f, 2020 + round),
        ]);
        const client = await dependencies.clientService.getClient(f.owner, f.client.id);
        const open = await dependencies.repositories.cases.countOpenForClient(f.client.id);
        // Either the case landed first and the close was refused, or the close
        // won and the case was refused. Never both.
        if (client.state === 'archived') {
          expect(open).toBe(0);
          expect(closed.status).toBe('fulfilled');
          expect(opened).toMatchObject({
            status: 'rejected',
            reason: { code: 'CLIENT_ARCHIVED' },
          });
        } else {
          expect(open).toBe(1);
          expect(closed).toMatchObject({
            status: 'rejected',
            reason: { code: 'CLIENT_HAS_OPEN_CASES' },
          });
          expect(opened.status).toBe('fulfilled');
        }
      }
    });

    it('rejects direct status updates, history edits, and changes to published versions', async () => {
      const f = await fixture();
      const taxCase = await openCase(f, 2025);
      await expect(
        executor.query(
          "UPDATE tax_cases SET current_status_key = 'completed', current_status_name = 'Completed', current_status_kind = 'completed' WHERE id = $1",
          [taxCase.id],
        ),
      ).rejects.toThrow(/recorded transition/u);
      await expect(
        executor.query("UPDATE case_status_history SET note = 'x' WHERE case_id = $1", [
          taxCase.id,
        ]),
      ).rejects.toThrow(/append-only/u);
      await expect(
        executor.query('DELETE FROM case_status_history WHERE case_id = $1', [taxCase.id]),
      ).rejects.toThrow(/append-only/u);
      await expect(
        executor.query('DELETE FROM tax_cases WHERE id = $1', [taxCase.id]),
      ).rejects.toThrow(/never deleted/u);
      await expect(
        executor.query('UPDATE tax_cases SET service_fee_minor = 1 WHERE id = $1', [taxCase.id]),
      ).rejects.toThrow(/immutable/u);
      await expect(
        executor.query(
          "UPDATE workflow_template_versions SET definition = '{}'::jsonb WHERE id = $1",
          [f.version.id],
        ),
      ).rejects.toThrow(/immutable/u);
      await expect(
        executor.query(
          `UPDATE case_checklist_items
           SET state = 'verified', completed_by = $2, completed_at = now(), reviewed_by = $2, reviewed_at = now()
           WHERE case_id = $1 AND review_required`,
          [taxCase.id, f.owner.userId],
        ),
      ).rejects.toThrow();
      await expect(
        executor.query('UPDATE tax_cases SET deleted_at = now() WHERE id = $1', [taxCase.id]),
      ).rejects.toThrow();
    });

    it('lets exactly one of two concurrent transitions and duplicate creates win', async () => {
      const f = await fixture();
      const taxCase = await openCase(f, 2024);
      tick();
      const results = await Promise.allSettled(
        (['collecting_documents', 'cancelled'] as const).map((toStatus) =>
          dependencies.caseService.transitionCase({
            actor: f.owner,
            caseId: taxCase.id,
            request: { toStatus, note: '' },
            expectedVersion: 1,
            requestId: `db-race-${toStatus}`,
          }),
        ),
      );
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((result) => result.status === 'rejected');
      expect(rejected?.status === 'rejected' ? rejected.reason : null).toMatchObject({
        status: 412,
      });
      const rows = await executor.query(
        'SELECT count(*)::int AS n FROM case_status_history WHERE case_id = $1',
        [taxCase.id],
      );
      expect(rows[0]?.['n']).toBe(2);

      tick();
      const creates = await Promise.allSettled([openCase(f, 2023), openCase(f, 2023)]);
      expect(creates.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const blocked = creates.find((result) => result.status === 'rejected');
      expect(blocked?.status === 'rejected' ? blocked.reason : null).toMatchObject({
        code: 'CASE_DUPLICATE_BLOCKED',
      });
    });

    it('seeds the default services on valid published workflows (migration 0016)', async () => {
      const services = await executor.query(
        `SELECT s.name, c.name AS category, v.definition
         FROM service_types s
         JOIN service_categories c ON c.id = s.category_id
         JOIN workflow_template_versions v
           ON v.template_id = s.workflow_template_id AND v.state = 'published'
         WHERE s.created_by IS NULL AND s.deleted_at IS NULL`,
      );
      const perCategory = new Map<string, number>();
      for (const row of services) {
        const category = String(row['category']);
        perCategory.set(category, (perCategory.get(category) ?? 0) + 1);
        // Every name carries its category prefix, so names stay unique across categories.
        expect(String(row['name']).startsWith(`${category} - `)).toBe(true);
        const definition = WorkflowDefinitionSchema.parse(row['definition']);
        expect(validateWorkflowDefinition(definition)).toEqual([]);
      }
      expect(Object.fromEntries(perCategory)).toEqual({
        'Income Tax': 16,
        'Sales Tax': 14,
        'Sales Tax on Services': 5,
        'Agri. Income Tax': 3,
      });
    });

    it('seeds the categories and guards categories and service links in the database (TD-311)', async () => {
      const seeded = await executor.query(
        `SELECT id, name FROM service_categories
         WHERE created_by IS NULL ORDER BY sort_order`,
      );
      expect(seeded.map((row) => row['name'])).toEqual([
        'Income Tax',
        'Sales Tax',
        'Sales Tax on Services',
        'Agri. Income Tax',
      ]);
      expect(seeded[0]?.['id']).toBe(INCOME_TAX_CATEGORY_ID);

      const f = await fixture();
      // Migration 0014 refuses to run against a catalog that already has services.
      const migration = await readFile(
        join(migrationsDirectory, '0014_service_categories.sql'),
        'utf8',
      );
      const guard = /DO \$\$[\s\S]*?\$\$;/u.exec(migration)?.[0];
      expect(guard).toContain('needs an empty service catalog');
      await expect(executor.query(guard!)).rejects.toThrow(/needs an empty service catalog/u);
      await expect(
        executor.query('DELETE FROM service_categories WHERE id = $1', [INCOME_TAX_CATEGORY_ID]),
      ).rejects.toThrow(/never deleted/u);
      await expect(
        executor.query('UPDATE service_categories SET deleted_at = now() WHERE id = $1', [
          INCOME_TAX_CATEGORY_ID,
        ]),
      ).rejects.toThrow(/active services/u);
      await expect(
        executor.query('UPDATE service_types SET workflow_template_id = NULL WHERE id = $1', [
          f.service.id,
        ]),
      ).rejects.toThrow();

      tick();
      const owner = f.owner;
      const draftOnly = await dependencies.workflowTemplateService.create({
        actor: owner,
        requestId: 'db-draft-only',
        request: {
          name: `Draft-only workflow ${String(clockNow.getTime())}`,
          description: '',
          definition: STARTER_WORKFLOW_DEFINITION,
        },
      });
      await expect(
        executor.query('UPDATE service_types SET workflow_template_id = $2 WHERE id = $1', [
          f.service.id,
          draftOnly.id,
        ]),
      ).rejects.toThrow(/published version/u);

      tick();
      const category = await dependencies.serviceCategoryService.create({
        actor: owner,
        requestId: 'db-category',
        request: { name: `Archived ${String(clockNow.getTime())}`, description: '', sortOrder: 90 },
      });
      tick();
      await dependencies.serviceCategoryService.setArchived({
        actor: owner,
        id: category.id,
        archived: true,
        expectedVersion: 1,
        requestId: 'db-category-archive',
      });
      await expect(
        executor.query('UPDATE service_types SET category_id = $2 WHERE id = $1', [
          f.service.id,
          category.id,
        ]),
      ).rejects.toThrow(/active category/u);
    });

    it('never leaves an active service in an archived category when the two race (TD-311)', async () => {
      const f = await fixture();
      for (let round = 0; round < 3; round += 1) {
        tick();
        const category = await dependencies.serviceCategoryService.create({
          actor: f.owner,
          requestId: `db-race-category-${String(round)}`,
          request: {
            name: `Race ${String(clockNow.getTime())}`,
            description: '',
            sortOrder: 80,
          },
        });
        tick();
        const results = await Promise.allSettled([
          dependencies.serviceCategoryService.setArchived({
            actor: f.owner,
            id: category.id,
            archived: true,
            expectedVersion: 1,
            requestId: `db-race-archive-${String(round)}`,
          }),
          dependencies.serviceTypeService.create({
            actor: f.owner,
            requestId: `db-race-service-${String(round)}`,
            request: {
              name: `Race service ${String(clockNow.getTime())}`,
              description: '',
              defaultFeeMinor: 0,
              defaultDeadlineOffsetDays: 0,
              duplicateCasePolicy: 'warn',
              categoryId: category.id,
              workflowTemplateId: f.service.workflowTemplate.id,
            },
          }),
        ]);
        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        const rejected = results.find((result) => result.status === 'rejected');
        expect(rejected?.status === 'rejected' ? rejected.reason : null).toMatchObject({
          status: 409,
        });
        const stranded = await executor.query(
          `SELECT count(*)::int AS n
           FROM service_types s JOIN service_categories c ON c.id = s.category_id
           WHERE s.deleted_at IS NULL AND c.deleted_at IS NOT NULL`,
        );
        expect(stranded[0]?.['n']).toBe(0);
      }
    });

    it('computes queues in SQL exactly as the reference predicate does', async () => {
      const f = await fixture();
      await openCase(f, 2019, '2025-12-01');
      await openCase(f, 2018, '2026-01-03');
      const all = await executor.query('SELECT id FROM tax_cases');
      const records = await Promise.all(
        all.map(
          async (row) => (await dependencies.repositories.cases.findById(String(row['id'])))!,
        ),
      );
      for (const view of CASE_VIEWS) {
        for (const [restrict, categoryServiceTypeIds] of [
          [null, null],
          [f.reviewer.userId, null],
          [null, [f.service.id]],
          [null, []],
        ] as const) {
          const filter: CaseQueryFilter = {
            view,
            today: '2026-01-01',
            dueSoonUntil: '2026-01-08',
            actorUserId: f.owner.userId,
            restrictToAssignedUserId: restrict,
            serviceTypeId: null,
            categoryServiceTypeIds,
            statusKey: null,
            primaryConsultantUserId: null,
            reviewerUserId: null,
            taxYear: null,
            clientId: null,
          };
          const expected = records.filter((record) => matchesCaseFilter(record, filter)).length;
          expect(await dependencies.repositories.cases.count(filter), view).toBe(expected);
          const page = await dependencies.repositories.cases.list({
            ...filter,
            limit: 100,
            after: null,
          });
          expect(page.cases.length, view).toBe(expected);
        }
      }
    });
  });
});
