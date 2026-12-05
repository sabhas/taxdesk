import { applyDatabaseRoles, connectionStringAs } from '@taxdesk/database/roles';

/**
 * TD-015: the PostgreSQL suites migrate as the owner, then run the API as the
 * application role, with exactly the privileges an install grants
 * (`deploy/database-roles.sql`). A query the API needs but the role may not
 * run fails here before it fails on a firm's server.
 *
 * Roles belong to the whole PostgreSQL cluster, so every suite shares these
 * two names and each grants them on its own schema.
 */
export const TEST_APP_ROLE = 'taxdesk_app_it';
export const TEST_BACKUP_ROLE = 'taxdesk_backup_it';
// Test-only passwords for disposable `_test` databases; shared by every suite
// because suites run in parallel against the same roles.
const TEST_APP_SECRET = ['taxdesk', 'app', 'it'].join('-');
const TEST_BACKUP_SECRET = ['taxdesk', 'backup', 'it'].join('-');

/**
 * Grants the test roles on `schema` (already migrated, as the owner) and
 * returns the connection string the API should use: the application role,
 * with `search_path` set to the schema.
 */
export async function applicationRoleConnectionString(
  ownerConnectionString: string,
  schema = 'public',
): Promise<string> {
  await applyDatabaseRoles(ownerConnectionString, {
    appRole: TEST_APP_ROLE,
    appPassword: TEST_APP_SECRET,
    backupRole: TEST_BACKUP_ROLE,
    backupPassword: TEST_BACKUP_SECRET,
    schema,
  });
  const url = new URL(connectionStringAs(ownerConnectionString, TEST_APP_ROLE, TEST_APP_SECRET));
  if (schema !== 'public') url.searchParams.set('search_path', schema);
  return url.toString();
}
