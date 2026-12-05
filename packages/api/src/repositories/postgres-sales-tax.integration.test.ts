import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createSqlExecutor, type SqlExecutor } from '@taxdesk/database';
import {
  DirectoryMigrationSource,
  createPostgresExecutor,
  runMigrations,
} from '@taxdesk/database/migrations';
import { ClientCreateRequestSchema, CaseCreateRequestSchema } from '@taxdesk/shared';
import { bytesToBase64Url } from '../crypto/encoding.js';
import { createPasswordHasher } from '../crypto/password.js';
import { createSecretCipher } from '../crypto/cipher.js';
import { buildDependencies, type AppDependencies } from '../dependencies.js';
import { BootstrapService } from '../domain/auth/bootstrap-service.js';
import type { Actor } from '../domain/auth/types.js';
import { matchesCaseFilter, type CaseQueryFilter } from '../domain/cases/types.js';
import type { Repositories } from './ports.js';
import { applicationRoleConnectionString } from '../testing/database-roles.js';

/**
 * Epic 10 and migration 0018 against PostgreSQL: the seeded monthly services
 * and mapping, the monthly job under concurrent runs (the unique index keeps
 * it to one case), the period triggers, the frequency guard, the period
 * filter agreeing with the reference predicate, and append-only job runs.
 * The suite runs in its own schema so it never races the other suites.
 */

const baseConnectionString =
  process.env['TAXDESK_API_TEST_DATABASE_URL'] ??
  process.env['TAXDESK_MIGRATIONS_TEST_DATABASE_URL'];

const SCHEMA = 'taxdesk_sales_tax_it';
const STR_ORIGINAL_ID = '019ab3f0-0000-7000-8000-000000030021';
const STR_REVISED_ID = '019ab3f0-0000-7000-8000-000000030022';
const PSTR_ID = '019ab3f0-0000-7000-8000-000000030035';

function assertDisposable(url: string): void {
  const name = new URL(url).pathname.replace(/^\//u, '');
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to run against "${name}": the database name must end with "_test".`);
  }
}

function withSchema(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set('search_path', SCHEMA);
  return parsed.toString();
}

const describeWithDatabase = baseConnectionString === undefined ? describe.skip : describe;
const migrationsDirectory = fileURLToPath(
  new URL('../../../database/migrations/', import.meta.url),
);

describeWithDatabase('recurring sales tax returns against PostgreSQL', () => {
  let executor: SqlExecutor;
  let dependencies: AppDependencies;
  let repositories: Repositories;
  let clockNow: Date;
  let owner: Actor;
  let cnicCounter = 0;

  const tick = (): void => {
    clockNow = new Date(clockNow.getTime() + 1_000);
  };

  async function createClient(flags: { gst?: boolean; pst?: boolean }): Promise<string> {
    tick();
    cnicCounter += 1;
    const client = await dependencies.clientService.createClient({
      actor: owner,
      requestId: `st-db-client-${String(cnicCounter)}`,
      request: ClientCreateRequestSchema.parse({
        type: 'individual',
        legalName: `Synthetic Seller ${String(cnicCounter)}`,
        cnic: `00000-${String(4_000_000 + cnicCounter).padStart(7, '0')}-1`,
        contacts: [],
        assignedManagerUserId: owner.userId,
        registeredForGst: flags.gst ?? false,
        registeredForPst: flags.pst ?? false,
      }),
    });
    return client.id;
  }

  /**
   * Copies a case row with changes, to probe triggers and indexes directly.
   * The copy gets its own initial status history row, as the status trigger
   * requires, in one transaction.
   */
  async function cloneCase(caseId: string, changes: Record<string, unknown>): Promise<void> {
    const cloneId = String(changes['id']);
    const historyId = cloneId.replace(/0a(\d{4})$/u, '0b$1');
    await executor.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO case_status_history
         SELECT (jsonb_populate_record(NULL::case_status_history,
                   to_jsonb(h) || jsonb_build_object('id', $2::uuid, 'case_id', $3::uuid))).*
         FROM case_status_history h
         JOIN tax_cases c ON c.current_status_history_id = h.id
         WHERE c.id = $1`,
        [caseId, historyId, cloneId],
      );
      await tx.query(
        `INSERT INTO tax_cases
         SELECT (jsonb_populate_record(NULL::tax_cases, to_jsonb(c) || $2::text::jsonb)).*
         FROM tax_cases c WHERE c.id = $1`,
        [caseId, JSON.stringify({ ...changes, current_status_history_id: historyId })],
      );
    });
  }

  beforeAll(async () => {
    assertDisposable(baseConnectionString!);
    const connectionString = withSchema(baseConnectionString!);
    const admin = createPostgresExecutor(baseConnectionString!);
    await admin.execute(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.execute(`CREATE SCHEMA ${SCHEMA}`);
    await admin.close();
    const migrations = createPostgresExecutor(connectionString);
    await runMigrations({
      executor: migrations,
      source: new DirectoryMigrationSource(migrationsDirectory),
    });
    await migrations.close();

    // 15 November 2026, 09:00 in Karachi.
    clockNow = new Date('2026-11-15T04:00:00.000Z');
    // TD-015: migrated as the owner above; the API runs as the application role.
    const applicationConnectionString = await applicationRoleConnectionString(
      baseConnectionString!,
      SCHEMA,
    );
    executor = createSqlExecutor(applicationConnectionString, {
      requireTls: !/[?&]sslmode=disable/u.test(applicationConnectionString),
      maxConnections: 6,
    });
    const key = bytesToBase64Url(new Uint8Array(32).fill(5));
    dependencies = buildDependencies({
      executor,
      authConfig: {
        mfaEncryptionKey: key,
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
      cipher: createSecretCipher(key),
    });
    repositories = dependencies.repositories;
    const bootstrap = new BootstrapService({
      repositories,
      unitOfWork: dependencies.unitOfWork,
      passwordHasher: dependencies.passwordHasher,
      tokenHasher: dependencies.tokenHasher,
      clock: dependencies.clock,
    });
    const result = await bootstrap.bootstrap({
      firmName: 'Sales Tax Firm',
      username: 'owner',
      displayName: 'Owner',
      password: 'correct horse battery staple',
    });
    const user = await repositories.users.findById(result.userId);
    const session = await dependencies.sessionService.issue(user!, {
      mfaVerified: true,
      requestId: 'st-db-session',
    });
    owner = (await dependencies.sessionService.validate(session.token))!;
  }, 60_000);

  afterAll(async () => {
    await executor.close();
  });

  it('seeds the monthly services and maps GST and PST to them', async () => {
    const original = await repositories.serviceTypes.findById(STR_ORIGINAL_ID);
    const revised = await repositories.serviceTypes.findById(STR_REVISED_ID);
    const pstr = await repositories.serviceTypes.findById(PSTR_ID);
    expect(original).toMatchObject({
      filingFrequency: 'monthly',
      monthlyDueDay: 18,
      duplicateCasePolicy: 'block',
    });
    expect(revised).toMatchObject({ filingFrequency: 'monthly', duplicateCasePolicy: 'warn' });
    expect(pstr).toMatchObject({ filingFrequency: 'monthly', duplicateCasePolicy: 'block' });
    const mapping = await dependencies.salesTaxService.getMapping();
    expect(mapping.entries.map((entry) => [entry.registration, entry.service?.id])).toEqual([
      ['gst', STR_ORIGINAL_ID],
      ['pst', PSTR_ID],
    ]);
  });

  it('opens each case once under concurrent runs, then lists and filters it', async () => {
    const gstClient = await createClient({ gst: true });
    const pstClient = await createClient({ pst: true });
    const registered = await repositories.clients.listSalesTaxRegistered('gst');
    expect(registered.map((client) => client.id)).toContain(gstClient);
    expect(registered.map((client) => client.id)).not.toContain(pstClient);

    // 1 December 2026, 00:05 in Karachi.
    clockNow = new Date('2026-11-30T19:05:00.000Z');
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const runs = await Promise.all(
      [1, 2, 3].map((n) =>
        dependencies.salesTaxService.runJob({
          trigger: 'schedule',
          requestedBy: null,
          requestId: `st-db-run-${String(n)}`,
        }),
      ),
    );
    expect(runs.every((run) => run.status === 'succeeded')).toBe(true);
    expect(runs.reduce((sum, run) => sum + run.createdCount, 0)).toBe(2);

    const rows = await executor.query<{
      client_id: string;
      service_type_id: string;
      period: string;
      tax_year: number;
      due_date: string;
      created_by: string | null;
    }>(
      `SELECT client_id, service_type_id, to_char(tax_period, 'YYYY-MM') AS period, tax_year,
              to_char(due_date, 'YYYY-MM-DD') AS due_date, created_by
       FROM tax_cases WHERE opened_automatically ORDER BY service_type_id`,
    );
    expect(rows).toEqual([
      {
        client_id: gstClient,
        service_type_id: STR_ORIGINAL_ID,
        period: '2026-11',
        tax_year: 2027,
        due_date: '2026-12-18',
        created_by: null,
      },
      {
        client_id: pstClient,
        service_type_id: PSTR_ID,
        period: '2026-11',
        tax_year: 2027,
        due_date: '2026-12-18',
        created_by: null,
      },
    ]);
    const status = await dependencies.salesTaxService.status();
    expect(status.runs).toHaveLength(3);
    expect(status.stale).toBe(false);

    // The SQL period filter agrees with the reference predicate.
    const filter: CaseQueryFilter = {
      view: 'any',
      today: '2026-12-01',
      dueSoonUntil: '2026-12-08',
      actorUserId: owner.userId,
      restrictToAssignedUserId: null,
      serviceTypeId: null,
      statusKey: null,
      primaryConsultantUserId: null,
      reviewerUserId: null,
      taxYear: null,
      taxPeriod: '2026-11',
      clientId: null,
    };
    const page = await repositories.cases.list({ ...filter, limit: 50, after: null });
    const all = await repositories.cases.list({
      ...filter,
      taxPeriod: null,
      limit: 50,
      after: null,
    });
    expect(page.cases.map((c) => c.id).sort()).toEqual(
      all.cases
        .filter((c) => matchesCaseFilter(c, filter))
        .map((c) => c.id)
        .sort(),
    );
    expect(page.cases).toHaveLength(2);
    const none = await repositories.cases.list({
      ...filter,
      taxPeriod: '2026-10',
      limit: 50,
      after: null,
    });
    expect(none.cases).toHaveLength(0);
  });

  it('enforces the period rules, immutability, and the automatic-case index', async () => {
    const [automatic] = await executor.query<{ id: string }>(
      `SELECT id FROM tax_cases WHERE opened_automatically AND service_type_id = $1`,
      [STR_ORIGINAL_ID],
    );
    const id = automatic!.id;
    // A second automatic case for the same client, service, and period.
    await expect(
      cloneCase(id, { id: '019ab3f0-0000-7000-8000-0000000a0001', case_code: 'TC-90001' }),
    ).rejects.toThrow(/tax_cases_automatic_period_key/u);
    // A monthly case without a period.
    await expect(
      cloneCase(id, {
        id: '019ab3f0-0000-7000-8000-0000000a0002',
        case_code: 'TC-90002',
        opened_automatically: false,
        tax_period: null,
      }),
    ).rejects.toThrow(/needs a tax period/u);
    // A tax year that does not contain the period.
    await expect(
      cloneCase(id, {
        id: '019ab3f0-0000-7000-8000-0000000a0003',
        case_code: 'TC-90003',
        opened_automatically: false,
        tax_year: 2026,
      }),
    ).rejects.toThrow(/tax year must contain/u);
    // An annual service with a period.
    const [annual] = await executor.query<{ id: string }>(
      `SELECT id FROM service_types WHERE filing_frequency = 'annual' LIMIT 1`,
    );
    await expect(
      cloneCase(id, {
        id: '019ab3f0-0000-7000-8000-0000000a0004',
        case_code: 'TC-90004',
        opened_automatically: false,
        service_type_id: annual!.id,
      }),
    ).rejects.toThrow(/annual service has no tax period/u);
    // A period never changes.
    await expect(
      executor.query(`UPDATE tax_cases SET tax_period = '2026-10-01' WHERE id = $1`, [id]),
    ).rejects.toThrow(/immutable/u);
    // Nor does a service's frequency once it has cases.
    await expect(
      executor.query(
        `UPDATE service_types SET filing_frequency = 'annual', monthly_due_day = NULL WHERE id = $1`,
        [STR_ORIGINAL_ID],
      ),
    ).rejects.toThrow(/frequency of a service with cases/u);
    // Job runs are append-only.
    await expect(executor.query(`DELETE FROM sales_tax_job_runs`)).rejects.toThrow();
  });

  it('blocks a manual case for a month the job already opened', async () => {
    const [automatic] = await executor.query<{ client_id: string }>(
      `SELECT client_id FROM tax_cases WHERE opened_automatically AND service_type_id = $1`,
      [STR_ORIGINAL_ID],
    );
    tick();
    await expect(
      dependencies.caseService.createCase({
        actor: owner,
        requestId: 'st-db-manual',
        request: CaseCreateRequestSchema.parse({
          clientId: automatic!.client_id,
          serviceTypeId: STR_ORIGINAL_ID,
          taxPeriod: '2026-11',
          dueDate: '2026-12-18',
          primaryConsultantUserId: owner.userId,
          reviewerUserId: null,
        }),
      }),
    ).rejects.toMatchObject({ code: 'CASE_DUPLICATE_BLOCKED' });
    tick();
    const october = await dependencies.caseService.createCase({
      actor: owner,
      requestId: 'st-db-manual-2',
      request: CaseCreateRequestSchema.parse({
        clientId: automatic!.client_id,
        serviceTypeId: STR_ORIGINAL_ID,
        taxPeriod: '2026-10',
        dueDate: '2026-11-18',
        primaryConsultantUserId: owner.userId,
        reviewerUserId: null,
      }),
    });
    expect(october).toMatchObject({ taxPeriod: '2026-10', taxYear: 2027 });
  });
});
