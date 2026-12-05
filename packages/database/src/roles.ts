import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';

/**
 * TD-015: applies `deploy/database-roles.sql`, the file every install runs
 * through its postgres container, from TypeScript. Test suites use it to run
 * the API as the application role instead of the owner, against exactly the
 * privileges an install grants. Nothing in the image imports this module.
 */

export const DATABASE_ROLES_SQL_PATH = fileURLToPath(
  new URL('../../../deploy/database-roles.sql', import.meta.url),
);

/** Role names used by an install's Compose project (`deploy/compose.yml`). */
export const INSTALL_APP_ROLE = 'taxdesk_app';
export const INSTALL_BACKUP_ROLE = 'taxdesk_backup';

export interface DatabaseRolesOptions {
  readonly appRole: string;
  readonly appPassword: string;
  readonly backupRole: string;
  readonly backupPassword: string;
  /** Default `public`. */
  readonly schema?: string;
}

/**
 * The statements `taxdesk` sends to psql: settings first (as SET LOCAL, so
 * they end with the transaction), then the file. The caller runs the text in
 * one transaction.
 */
export function databaseRolesScript(sql: string, options: DatabaseRolesOptions): string {
  const literal = (value: string): string => `'${value.replaceAll("'", "''")}'`;
  const settings: [string, string][] = [
    ['taxdesk.app_role', options.appRole],
    ['taxdesk.app_password', options.appPassword],
    ['taxdesk.backup_role', options.backupRole],
    ['taxdesk.backup_password', options.backupPassword],
    ['taxdesk.schema', options.schema ?? 'public'],
  ];
  return [...settings.map(([name, value]) => `SET LOCAL ${name} = ${literal(value)};`), sql].join(
    '\n',
  );
}

/**
 * Runs the roles file as the connection's user, which must own the database's
 * objects and be allowed to create roles (an install's POSTGRES_USER).
 */
export async function applyDatabaseRoles(
  ownerConnectionString: string,
  options: DatabaseRolesOptions,
): Promise<void> {
  const sql = await readFile(DATABASE_ROLES_SQL_PATH, 'utf8');
  const client = postgres(ownerConnectionString, {
    max: 1,
    prepare: false,
    onnotice: () => undefined,
    ssl: /[?&]sslmode=disable(?:&|$)/u.test(ownerConnectionString) ? false : 'require',
  });
  try {
    await client.begin(async (transaction) => {
      await transaction.unsafe(databaseRolesScript(sql, options));
    });
  } finally {
    await client.end({ timeout: 5 });
  }
}

/** The same connection string, signed in as another role. */
export function connectionStringAs(
  connectionString: string,
  role: string,
  password: string,
): string {
  const url = new URL(connectionString);
  url.username = encodeURIComponent(role);
  url.password = encodeURIComponent(password);
  return url.toString();
}
