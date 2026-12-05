import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSqlExecutor, type SqlExecutor } from '@taxdesk/database';
import {
  DirectoryMigrationSource,
  createPostgresExecutor,
  runMigrations,
} from '@taxdesk/database/migrations';
import { ROLE_DEFINITIONS, ROLE_KEYS, newUuidV7 } from '@taxdesk/shared';
import { bytesToBase64Url } from '../crypto/encoding.js';
import { createPasswordHasher } from '../crypto/password.js';
import { createSecretCipher } from '../crypto/cipher.js';
import { buildDependencies, type AppDependencies } from '../dependencies.js';
import { BootstrapService } from '../domain/auth/bootstrap-service.js';
import type { Actor } from '../domain/auth/types.js';
import type { EntryWrite } from '../domain/bookkeeping/types.js';
import type { Repositories } from './ports.js';
import { applicationRoleConnectionString } from '../testing/database-roles.js';

/**
 * Epic 9 repositories, triggers, and migration 0017 against PostgreSQL. Runs in
 * its own schema so it never races the other database suites.
 */

const baseConnectionString =
  process.env['TAXDESK_API_TEST_DATABASE_URL'] ??
  process.env['TAXDESK_MIGRATIONS_TEST_DATABASE_URL'];

const SCHEMA = 'taxdesk_bookkeeping_it';
const RENT = '019ab3f1-0000-7000-8000-000000020001';
const UTILITIES = '019ab3f1-0000-7000-8000-000000020003';
const CONSULTATION = '019ab3f1-0000-7000-8000-000000020101';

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

describeWithDatabase('bookkeeping repositories and triggers against PostgreSQL', () => {
  let executor: SqlExecutor;
  let dependencies: AppDependencies;
  let repositories: Repositories;
  let clockNow: Date;
  let owner: Actor;
  let clientA: string;
  let requests = 0;

  const rid = (): string => `books-db-${String(++requests)}`;
  const idem = (): string => `idem-key-${String(++requests).padStart(12, '0')}`;
  const books = () => dependencies.bookkeepingService;
  const sql = async (text: string, values: unknown[] = []) => await executor.query(text, values);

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

    clockNow = new Date('2026-06-01T04:00:00.000Z');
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
      firmName: 'Books Firm',
      username: 'owner',
      displayName: 'Owner',
      password: 'correct horse battery staple',
    });
    const user = await repositories.users.findById(result.userId);
    const session = await dependencies.sessionService.issue(user!, {
      mfaVerified: true,
      requestId: 'books-db-session',
    });
    owner = (await dependencies.sessionService.validate(session.token))!;
    clientA = (
      await dependencies.clientService.createClient({
        actor: owner,
        requestId: 'books-db-client',
        request: {
          type: 'company',
          legalName: 'Books Client A',
          ntn: '7654321',
          contacts: [],
          assignedManagerUserId: owner.userId,
        },
      })
    ).id;
  });

  afterAll(async () => {
    await executor.close();
  });

  const draftBody = (overrides: Record<string, unknown> = {}) =>
    ({
      kind: 'expense',
      entryDate: '2026-05-20',
      categoryId: RENT,
      counterparty: 'Synthetic Landlord',
      method: 'bank_transfer',
      amountMinor: 5_000_000,
      description: '',
      clientId: null,
      caseId: null,
      reimbursable: false,
      ...overrides,
    }) as never;

  async function postedEntry(overrides: Record<string, unknown> = {}) {
    const entry = await books().createDraft({
      actor: owner,
      request: draftBody(overrides),
      requestId: rid(),
    });
    const { value } = await books().postEntry({
      actor: owner,
      id: entry.id,
      expectedVersion: entry.version,
      idempotencyKey: idem(),
      requestId: rid(),
    });
    return value;
  }

  const rawEntry = (overrides: Partial<EntryWrite> = {}): EntryWrite => {
    const at = clockNow.toISOString();
    return {
      id: newUuidV7(clockNow.getTime()),
      kind: 'expense',
      status: 'draft',
      entryDate: '2026-05-20',
      categoryId: RENT,
      counterparty: 'Synthetic',
      method: 'cash',
      amountMinor: 1_000,
      description: '',
      clientId: null,
      caseId: null,
      reimbursable: false,
      reversesEntryId: null,
      reversalReason: null,
      createdBy: owner.userId,
      postedAt: null,
      postedBy: null,
      createdAt: at,
      updatedAt: at,
      version: 1,
      ...overrides,
    };
  };

  it('seeds the permission grants that the shared role matrix declares', async () => {
    const rows = await sql(
      `SELECT r.key AS role, p.key AS permission
       FROM role_permissions rp
       JOIN roles r ON r.id = rp.role_id
       JOIN permissions p ON p.id = rp.permission_id
       WHERE p.key LIKE 'bookkeeping.%'`,
    );
    for (const role of ROLE_KEYS) {
      const granted = rows
        .filter((row) => row['role'] === role)
        .map((row) => row['permission'] as string)
        .sort();
      const expected = ROLE_DEFINITIONS[role].permissions
        .filter((permission) => permission.startsWith('bookkeeping.'))
        .sort();
      expect(granted, role).toEqual(expected);
    }
  });

  it('seeds the default categories and the settings row', async () => {
    const categories = await books().listCategories(owner, { state: 'active' });
    expect(categories.filter((c) => c.kind === 'expense').map((c) => c.name)).toContain('Rent');
    expect(categories.filter((c) => c.kind === 'income').map((c) => c.name)).toContain(
      'Consultation',
    );
    const settings = await books().getSettings(owner);
    expect(settings).toMatchObject({ fiscalYearStartMonth: 7, lockedThrough: null, version: 1 });
  });

  it('keeps category names unique per kind ignoring case, and never deletes them', async () => {
    await expect(
      books().createCategory({
        actor: owner,
        request: { kind: 'expense', name: 'rent' },
        requestId: rid(),
      }),
    ).rejects.toMatchObject({ code: 'BOOKKEEPING_CATEGORY_NAME_EXISTS' });
    await expect(sql('DELETE FROM bookkeeping_categories WHERE id = $1', [RENT])).rejects.toThrow(
      /never deleted/u,
    );
  });

  it('rejects a category of the wrong kind and a non-positive amount in the database', async () => {
    await expect(
      repositories.bookkeepingEntries.create(rawEntry({ categoryId: CONSULTATION })),
    ).rejects.toThrow(/same kind/u);
    await expect(
      repositories.bookkeepingEntries.create(rawEntry({ amountMinor: 0 })),
    ).rejects.toThrow();
    await expect(
      repositories.bookkeepingEntries.create(
        rawEntry({ kind: 'income', categoryId: CONSULTATION, reimbursable: true }),
      ),
    ).rejects.toThrow();
  });

  it('makes posted entries immutable and undeletable, and lets drafts change', async () => {
    const entry = await postedEntry();
    await expect(
      sql('UPDATE bookkeeping_entries SET amount_minor = 1 WHERE id = $1', [entry.id]),
    ).rejects.toThrow(/immutable/u);
    await expect(sql('DELETE FROM bookkeeping_entries WHERE id = $1', [entry.id])).rejects.toThrow(
      /never deleted/u,
    );
    const draft = await books().createDraft({
      actor: owner,
      request: draftBody(),
      requestId: rid(),
    });
    await sql('UPDATE bookkeeping_entries SET description = $2 WHERE id = $1', [draft.id, 'ok']);
    await sql('DELETE FROM bookkeeping_entries WHERE id = $1', [draft.id]);
  });

  it('rejects a reversal that does not repeat the entry, a reversal of a reversal, and a second reversal', async () => {
    const entry = await postedEntry();
    const base = {
      status: 'posted' as const,
      reversesEntryId: entry.id,
      reversalReason: 'Test.',
      postedAt: clockNow.toISOString(),
      postedBy: owner.userId,
    };
    await expect(
      repositories.bookkeepingEntries.create(rawEntry({ ...base, amountMinor: 1 })),
    ).rejects.toThrow(/repeat the entry/u);
    await expect(
      repositories.bookkeepingEntries.create(
        rawEntry({
          ...base,
          amountMinor: 5_000_000,
          method: 'bank_transfer',
          entryDate: '2026-05-01',
        }),
      ),
    ).rejects.toThrow(/before the entry/u);
    const good = rawEntry({
      ...base,
      amountMinor: 5_000_000,
      method: 'bank_transfer',
      entryDate: '2026-06-01',
    });
    await repositories.bookkeepingEntries.create(good);
    await expect(
      repositories.bookkeepingEntries.create({ ...good, id: newUuidV7(clockNow.getTime() + 1) }),
    ).rejects.toMatchObject({ name: 'DuplicateReversalError' });
    await expect(
      repositories.bookkeepingEntries.create(
        rawEntry({
          ...base,
          reversesEntryId: good.id,
          amountMinor: 5_000_000,
          method: 'bank_transfer',
          entryDate: '2026-06-02',
        }),
      ),
    ).rejects.toThrow(/cannot be reversed/u);
  });

  it('produces exactly one reversal when attempts race', async () => {
    const entry = await postedEntry();
    const results = await Promise.allSettled(
      [1, 2, 3, 4].map(
        async () =>
          await books().reverseEntry({
            actor: owner,
            id: entry.id,
            request: { reason: 'Duplicate entry.' },
            idempotencyKey: idem(),
            requestId: rid(),
          }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const failed of results.filter((r) => r.status === 'rejected')) {
      expect(failed.reason).toMatchObject({
        code: 'BOOKKEEPING_ALREADY_REVERSED',
      });
    }
    const count = await sql(
      'SELECT count(*)::int AS n FROM bookkeeping_entries WHERE reverses_entry_id = $1',
      [entry.id],
    );
    expect(count[0]!['n']).toBe(1);
  });

  it('posts once when the same key is used concurrently', async () => {
    const entry = await books().createDraft({
      actor: owner,
      request: draftBody(),
      requestId: rid(),
    });
    const key = idem();
    const results = await Promise.allSettled(
      [1, 2, 3].map(
        async () =>
          await books().postEntry({
            actor: owner,
            id: entry.id,
            expectedVersion: entry.version,
            idempotencyKey: key,
            requestId: rid(),
          }),
      ),
    );
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    const audit = await sql(
      "SELECT count(*)::int AS n FROM audit_events WHERE action = 'bookkeeping.entry.posted' AND entity_id = $1",
      [entry.id],
    );
    expect(audit[0]!['n']).toBe(1);
  });

  it('serializes posting with a lock change: a post racing the lock either wins first or is refused', async () => {
    const entry = await books().createDraft({
      actor: owner,
      request: draftBody({ entryDate: '2026-02-10' }),
      requestId: rid(),
    });
    const settings = await books().getSettings(owner);
    const [posting, locking] = await Promise.allSettled([
      books().postEntry({
        actor: owner,
        id: entry.id,
        expectedVersion: entry.version,
        idempotencyKey: idem(),
        requestId: rid(),
      }),
      books().updateSettings({
        actor: owner,
        request: { fiscalYearStartMonth: 7, lockedThrough: '2026-02-28' },
        expectedVersion: settings.version,
        requestId: rid(),
      }),
    ]);
    expect(locking.status).toBe('fulfilled');
    const stored = await sql('SELECT status FROM bookkeeping_entries WHERE id = $1', [entry.id]);
    if (posting.status === 'fulfilled') {
      expect(stored[0]!['status']).toBe('posted');
    } else {
      expect((posting.reason as { code: string }).code).toBe('BOOKKEEPING_PERIOD_LOCKED');
      expect(stored[0]!['status']).toBe('draft');
    }
    // Locked from here on, whatever the race did.
    await expect(
      books().postEntry({
        actor: owner,
        id: (
          await books().createDraft({
            actor: owner,
            request: draftBody({ entryDate: '2026-02-11' }),
            requestId: rid(),
          })
        ).id,
        expectedVersion: 1,
        idempotencyKey: idem(),
        requestId: rid(),
      }),
    ).rejects.toMatchObject({ code: 'BOOKKEEPING_PERIOD_LOCKED' });
    const current = await books().getSettings(owner);
    await books().updateSettings({
      actor: owner,
      request: { fiscalYearStartMonth: 7, lockedThrough: null },
      expectedVersion: current.version,
      requestId: rid(),
    });
  });

  it('rejects two concurrent settings changes at the same version', async () => {
    const settings = await books().getSettings(owner);
    const results = await Promise.allSettled(
      [1, 2].map(
        async (month) =>
          await books().updateSettings({
            actor: owner,
            request: { fiscalYearStartMonth: month, lockedThrough: null },
            expectedVersion: settings.version,
            requestId: rid(),
          }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')!.reason).toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    const current = await books().getSettings(owner);
    await books().updateSettings({
      actor: owner,
      request: { fiscalYearStartMonth: 7, lockedThrough: null },
      expectedVersion: current.version,
      requestId: rid(),
    });
  });

  it('keeps receipt references append-only', async () => {
    const entry = await books().createDraft({
      actor: owner,
      request: draftBody(),
      requestId: rid(),
    });
    await repositories.bookkeepingReceipts.create({
      id: newUuidV7(clockNow.getTime()),
      entryId: entry.id,
      providerType: 'fake',
      externalItemId: `item-${entry.id}`,
      externalDriveId: null,
      fileName: 'r.pdf',
      contentType: 'application/pdf',
      sizeBytes: 10,
      uploadedBy: owner.userId,
      createdAt: clockNow.toISOString(),
    });
    await expect(
      sql('DELETE FROM bookkeeping_receipts WHERE entry_id = $1', [entry.id]),
    ).rejects.toThrow();
    await expect(
      sql("UPDATE bookkeeping_receipts SET file_name = 'x.pdf' WHERE entry_id = $1", [entry.id]),
    ).rejects.toThrow();
  });

  it('reconciles the monthly summary with the profit and loss, and the report totals with raw SQL', async () => {
    await postedEntry({ entryDate: '2026-03-05', amountMinor: 300_000, categoryId: UTILITIES });
    await postedEntry({ entryDate: '2026-04-05', amountMinor: 700_000 });
    const income = await books().createDraft({
      actor: owner,
      request: draftBody({
        kind: 'income',
        categoryId: CONSULTATION,
        entryDate: '2026-04-06',
        amountMinor: 250_000,
      }),
      requestId: rid(),
    });
    await books().postEntry({
      actor: owner,
      id: income.id,
      expectedVersion: income.version,
      idempotencyKey: idem(),
      requestId: rid(),
    });
    const query = { from: '2026-01-01', to: '2026-06-30' };
    const pl = await books().profitAndLoss(owner, query);
    const monthly = await books().monthlySummary(owner, query);
    expect(monthly.totals.netMinor).toBe(pl.netMinor);
    expect(monthly.totals.expensesMinor).toBe(pl.expenses.totalMinor);
    expect(monthly.totals.otherIncomeMinor).toBe(pl.income.otherIncomeMinor);
    const raw = await sql(
      `SELECT
         COALESCE(sum(CASE WHEN kind = 'expense' THEN CASE WHEN reverses_entry_id IS NULL THEN amount_minor ELSE -amount_minor END END), 0)::bigint AS expenses,
         COALESCE(sum(CASE WHEN kind = 'income' THEN CASE WHEN reverses_entry_id IS NULL THEN amount_minor ELSE -amount_minor END END), 0)::bigint AS other_income
       FROM bookkeeping_entries WHERE status = 'posted' AND entry_date BETWEEN $1::date AND $2::date`,
      [query.from, query.to],
    );
    expect(Number(raw[0]!['expenses'])).toBe(pl.expenses.totalMinor);
    expect(Number(raw[0]!['other_income'])).toBe(pl.income.otherIncomeMinor);
  });

  it('lists unbilled reimbursable costs with their client and excludes reversed ones', async () => {
    const keep = await postedEntry({
      clientId: clientA,
      reimbursable: true,
      entryDate: '2026-05-02',
      amountMinor: 55_000,
    });
    const gone = await postedEntry({
      clientId: clientA,
      reimbursable: true,
      entryDate: '2026-05-03',
      amountMinor: 66_000,
    });
    await books().reverseEntry({
      actor: owner,
      id: gone.id,
      request: { reason: 'Billed directly.' },
      idempotencyKey: idem(),
      requestId: rid(),
    });
    const report = await books().unbilledReimbursable(owner, {
      from: '2026-05-01',
      to: '2026-05-31',
    });
    expect(report.items.map((item) => item.entryId)).toEqual([keep.id]);
    expect(report.items[0]?.clientCode).toMatch(/^CL-/u);
  });

  it('suggests vendors from past entries, newest first', async () => {
    await postedEntry({ counterparty: 'Zed Stationers' });
    const suggestions = await books().suggestCounterparties(owner, 'expense', 'zed');
    expect(suggestions).toEqual(['Zed Stationers']);
    expect(await books().suggestCounterparties(owner, 'expense', '100%_')).toEqual([]);
  });
});
