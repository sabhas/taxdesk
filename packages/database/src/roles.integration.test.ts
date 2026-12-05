import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPostgresExecutor } from './migrations/postgres-executor.js';
import { runMigrations } from './migrations/runner.js';
import { DirectoryMigrationSource } from './migrations/source.js';
import { applyDatabaseRoles, connectionStringAs } from './roles.js';

/**
 * TD-015: `deploy/database-roles.sql` against a real PostgreSQL database, in
 * its own schema of the disposable `_test` database. Proves the app role can
 * only read and write rows, cannot weaken an append-only guarantee, and that
 * the backup role can read everything and write nothing.
 */
const baseConnectionString = process.env['TAXDESK_MIGRATIONS_TEST_DATABASE_URL'];
const SCHEMA = 'taxdesk_roles_it';
const APP_ROLE = 'taxdesk_app_roles_it';
const BACKUP_ROLE = 'taxdesk_backup_roles_it';
// Test-only role passwords for a disposable database.
const APP_SECRET = ['app', 'roles', 'it'].join('-');
const BACKUP_SECRET = ['backup', 'roles', 'it'].join('-');
const migrationsDirectory = fileURLToPath(new URL('../migrations/', import.meta.url));

const describeWithDatabase = baseConnectionString === undefined ? describe.skip : describe;

function withSchema(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set('search_path', SCHEMA);
  return parsed.toString();
}

function connect(url: string): postgres.Sql {
  return postgres(url, {
    max: 1,
    prepare: false,
    onnotice: () => undefined,
    ssl: /[?&]sslmode=disable(?:&|$)/u.test(url) ? false : 'require',
  });
}

const ROLES = {
  appRole: APP_ROLE,
  appPassword: APP_SECRET,
  backupRole: BACKUP_ROLE,
  backupPassword: BACKUP_SECRET,
  schema: SCHEMA,
};

describeWithDatabase('database roles (TD-015) against PostgreSQL', () => {
  let owner: postgres.Sql;
  let app: postgres.Sql;
  let backup: postgres.Sql;
  const auditId = '01900000-0000-7000-8000-0000000000a1';

  beforeAll(async () => {
    const name = new URL(baseConnectionString!).pathname.replace(/^\//u, '');
    if (!name.endsWith('_test')) {
      throw new Error(`Refusing to run against "${name}": the name must end with "_test".`);
    }
    const admin = createPostgresExecutor(baseConnectionString!);
    await admin.execute(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.execute(`CREATE SCHEMA ${SCHEMA}`);
    await admin.close();
    const migrations = createPostgresExecutor(withSchema(baseConnectionString!));
    await runMigrations({
      executor: migrations,
      source: new DirectoryMigrationSource(migrationsDirectory),
    });
    await migrations.close();

    await applyDatabaseRoles(baseConnectionString!, ROLES);
    // A second run changes nothing and does not fail (every upgrade reruns it).
    await applyDatabaseRoles(baseConnectionString!, ROLES);

    owner = connect(withSchema(baseConnectionString!));
    app = connect(withSchema(connectionStringAs(baseConnectionString!, APP_ROLE, APP_SECRET)));
    backup = connect(
      withSchema(connectionStringAs(baseConnectionString!, BACKUP_ROLE, BACKUP_SECRET)),
    );
    await owner.unsafe(
      `INSERT INTO audit_events (id, occurred_at, action, entity_type, request_id)
       VALUES ('${auditId}', now(), 'roles.test_event', 'roles_test', 'req-roles-it')`,
    );
  });

  afterAll(async () => {
    await app.end({ timeout: 5 });
    await backup.end({ timeout: 5 });
    await owner.end({ timeout: 5 });
    const admin = createPostgresExecutor(baseConnectionString!);
    await admin.execute(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.close();
  });

  async function rejects(sql: postgres.Sql, statement: string): Promise<string> {
    try {
      await sql.begin(async (transaction) => {
        await transaction.unsafe(statement);
      });
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    throw new Error(`Expected the statement to fail: ${statement}`);
  }

  it('creates login roles with no elevated attribute and no membership', async () => {
    const rows = await owner.unsafe<
      {
        rolname: string;
        rolsuper: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolreplication: boolean;
        rolbypassrls: boolean;
        rolcanlogin: boolean;
        memberships: string[];
      }[]
    >(
      `SELECT r.rolname, r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication,
              r.rolbypassrls, r.rolcanlogin,
              coalesce(array_agg(g.rolname) FILTER (WHERE g.rolname IS NOT NULL), '{}') AS memberships
       FROM pg_roles r
       LEFT JOIN pg_auth_members m ON m.member = r.oid
       LEFT JOIN pg_roles g ON g.oid = m.roleid
       WHERE r.rolname IN ($1, $2)
       GROUP BY r.rolname, r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication,
                r.rolbypassrls, r.rolcanlogin
       ORDER BY r.rolname`,
      [APP_ROLE, BACKUP_ROLE],
    );
    expect(rows).toEqual([
      {
        rolname: APP_ROLE,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        rolbypassrls: false,
        rolcanlogin: true,
        memberships: [],
      },
      {
        rolname: BACKUP_ROLE,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        rolbypassrls: false,
        rolcanlogin: true,
        memberships: ['pg_read_all_data'],
      },
    ]);
  });

  it('lets the app read and write rows but owns no object', async () => {
    const [count] = await app.unsafe<{ n: string }[]>(
      'SELECT count(*)::text AS n FROM audit_events',
    );
    expect(Number(count?.n)).toBeGreaterThanOrEqual(1);
    await app.unsafe(
      `INSERT INTO audit_events (id, occurred_at, action, entity_type, request_id)
       VALUES ('01900000-0000-7000-8000-0000000000a2', now(), 'roles.app_insert', 'roles_test', 'req-roles-it')`,
    );
    const [owned] = await owner.unsafe<{ n: string }[]>(
      `SELECT count(*)::text AS n FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
       WHERE r.rolname IN ($1, $2)`,
      [APP_ROLE, BACKUP_ROLE],
    );
    expect(owned?.n).toBe('0');
  });

  it('keeps audit events append-only for the app', async () => {
    expect(
      await rejects(app, `UPDATE audit_events SET request_id = 'changed' WHERE id = '${auditId}'`),
    ).toMatch(/append-only/u);
    expect(await rejects(app, `DELETE FROM audit_events WHERE id = '${auditId}'`)).toMatch(
      /append-only/u,
    );
  });

  it('refuses every way the app could switch off or bypass a trigger', async () => {
    const triggers = await owner.unsafe<{ table_name: string; trigger_name: string }[]>(
      `SELECT c.relname AS table_name, t.tgname AS trigger_name
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND NOT t.tgisinternal
       ORDER BY 1, 2`,
      [SCHEMA],
    );
    expect(triggers.length).toBeGreaterThan(20);
    for (const { table_name, trigger_name } of triggers) {
      expect(
        await rejects(app, `ALTER TABLE "${table_name}" DISABLE TRIGGER "${trigger_name}"`),
      ).toMatch(/must be owner/u);
      expect(await rejects(app, `DROP TRIGGER "${trigger_name}" ON "${table_name}"`)).toMatch(
        /must be owner/u,
      );
      // TRUNCATE skips row triggers, so the app may never truncate.
      expect(await rejects(app, `TRUNCATE "${table_name}"`)).toMatch(/permission denied/u);
    }
    expect(
      await rejects(
        app,
        `CREATE OR REPLACE FUNCTION taxdesk_reject_append_only_mutation() RETURNS trigger
         LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$`,
      ),
    ).toMatch(/must be owner|permission denied/u);
    expect(await rejects(app, 'SET session_replication_role = replica')).toMatch(
      /permission denied/u,
    );
  });

  it('refuses schema, role and database changes and the migration ledger to the app', async () => {
    expect(await rejects(app, 'CREATE TABLE roles_probe (id int)')).toMatch(/permission denied/u);
    expect(await rejects(app, 'DROP TABLE audit_events')).toMatch(/must be owner/u);
    expect(await rejects(app, 'ALTER TABLE audit_events ADD COLUMN probe int')).toMatch(
      /must be owner/u,
    );
    expect(await rejects(app, 'CREATE ROLE roles_probe')).toMatch(/permission denied/u);
    // CREATE DATABASE cannot run in a transaction block, so not through rejects().
    await expect(app.unsafe('CREATE DATABASE roles_probe_test')).rejects.toThrow(
      /permission denied/u,
    );
    expect(await rejects(app, 'SELECT * FROM taxdesk_migration_ledger')).toMatch(
      /permission denied/u,
    );
  });

  it('gives tables created by a later migration the same row privileges', async () => {
    await owner.unsafe('CREATE TABLE roles_later_migration (id int PRIMARY KEY)');
    try {
      await app.unsafe('INSERT INTO roles_later_migration (id) VALUES (1)');
      expect(await rejects(app, 'TRUNCATE roles_later_migration')).toMatch(/permission denied/u);
    } finally {
      await owner.unsafe('DROP TABLE roles_later_migration');
    }
  });

  it('lets the backup role read every table, including the ledger, and write none', async () => {
    const [ledger] = await backup.unsafe<{ n: string }[]>(
      'SELECT count(*)::text AS n FROM taxdesk_migration_ledger',
    );
    expect(Number(ledger?.n)).toBeGreaterThan(10);
    await backup.unsafe('SELECT count(*) FROM audit_events');
    expect(
      await rejects(
        backup,
        `INSERT INTO audit_events (id, occurred_at, action, entity_type, request_id)
         VALUES ('01900000-0000-7000-8000-0000000000a3', now(), 'roles.backup', 'roles_test', 'r')`,
      ),
    ).toMatch(/permission denied/u);
    expect(await rejects(backup, 'CREATE TABLE roles_probe (id int)')).toMatch(
      /permission denied/u,
    );
  });

  it('removes a privilege or membership granted by hand on the next run', async () => {
    await owner.unsafe(`GRANT TRUNCATE ON audit_events TO ${APP_ROLE}`);
    await owner.unsafe(`GRANT pg_read_all_data TO ${APP_ROLE}`);
    await applyDatabaseRoles(baseConnectionString!, ROLES);
    expect(await rejects(app, 'TRUNCATE audit_events')).toMatch(/permission denied/u);
    expect(await rejects(app, 'SELECT * FROM taxdesk_migration_ledger')).toMatch(
      /permission denied/u,
    );
  });

  it('refuses to make the owner or one role serve as both', async () => {
    const ownerName = decodeURIComponent(new URL(baseConnectionString!).username);
    await expect(
      applyDatabaseRoles(baseConnectionString!, { ...ROLES, appRole: ownerName }),
    ).rejects.toThrow(/three different roles/u);
    await expect(
      applyDatabaseRoles(baseConnectionString!, { ...ROLES, backupRole: APP_ROLE }),
    ).rejects.toThrow(/three different roles/u);
  });
});
