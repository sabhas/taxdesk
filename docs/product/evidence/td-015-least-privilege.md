---
title: "TD-015 evidence: least privilege on installs"
status: local
last_reviewed: 2026-12-05
related:
  - ../prd/epic-00-foundation-and-platform.md
  - ../../adr/0020-least-privilege-on-installs.md
  - ../../guides/install-and-upgrade.md
---

# TD-015 evidence: least privilege on installs

Recorded on 2026-12-05 on a developer machine (Docker Desktop, macOS). This is local
evidence. It does not replace the vendor staging run, which still needs a real server
and a signed release. Every credential was generated for the run, kept in a scratch
folder with mode 600, and deleted with the stacks. Output is trimmed to the relevant
lines. Long JSON lines are shortened with `…`.

## Setup

- `taxdesk-td015:0.14.0` was built from commit `26fc417`, before TD-015.
  `taxdesk-td015:0.15.0` and `0.15.1` were built from the TD-015 working tree. 0.15.1
  carries the fix described in section 3. None of them is signed, so `install` and
  `upgrade` used the test-only `--unsigned-test-image` flag with
  `TAXDESK_ALLOW_UNSIGNED_TEST_IMAGES=1`.
- The backup target was MinIO (`bitnamilegacy/minio`) on a private Docker network, with
  its root credential. As expected, `check-target` therefore warned that the credential
  can delete. Upload-only credentials are covered by the TD-012 evidence.
- `TAXDESK_HOME` was a scratch copy of the `deploy/` bundle; `TAXDESK_PROJECT=taxdesk-td015`.
  A local Compose override published Caddy on 127.0.0.1:18443 and attached the
  `backup` and `restore` services to the MinIO network.
- The new bundle was put in place the way `infra/provision.sh` does it: every file in
  `deploy/` except the env example, which adds `database-roles.sql`.

## 1. Before: an install made before TD-015

The 0.14.0 bundle and image were installed with `taxdesk install --non-interactive`.

```text
$ docker compose … exec app sh -c 'env | cut -d= -f1' | grep -E 'BACKUP|SMTP|ALERT|REGISTRY|POSTGRES_PASSWORD'
ALERT_CHANNEL ALERT_WEBHOOK_URL BACKUP_ENCRYPTION_KEY BACKUP_RETENTION_DAYS BACKUP_S3_ACCESS_KEY_ID
BACKUP_S3_BUCKET BACKUP_S3_ENDPOINT BACKUP_S3_PATH_STYLE BACKUP_S3_PREFIX BACKUP_S3_REGION
BACKUP_S3_SECRET_ACCESS_KEY BACKUP_TIME POSTGRES_PASSWORD SMTP_PORT SMTP_SECURITY TAXDESK_REGISTRY_USERNAME
$ docker compose … exec app sh -c 'echo "$DATABASE_URL"'      # password masked
postgres://taxdesk:***@postgres:5432/taxdesk?sslmode=disable
$ … psql -U taxdesk -c "select rolname, rolsuper from pg_roles where rolname like 'taxdesk%'"
taxdesk|t
```

The web-facing app held the backup key, the bucket secret, the webhook URL and the
owner password. It signed in as a superuser.

## 2. Upgrade in place (criteria 1 and 2)

```text
$ taxdesk doctor                     # new bundle provisioned, not yet upgraded
ERROR: APP_DATABASE_PASSWORD is not set: this install predates separate database roles (TD-015). Run: sudo taxdesk upgrade <version>

$ TAXDESK_ALLOW_UNSIGNED_TEST_IMAGES=1 taxdesk upgrade 0.15.0 --unsigned-test-image
==> Verifying the signature of taxdesk-td015:0.15.0
WARNING: TEST ONLY: the signature of taxdesk-td015:0.15.0 was NOT verified.
==> Pulling taxdesk-td015:0.15.0
Added the database role passwords to …/taxdesk.env (TD-015); no other setting changed.
Copy the env file to the offline key store again.
==> Applying the database roles
==> Stopping the app for the upgrade (requests fail until it is back)
==> Pre-upgrade recovery snapshot and encrypted backup
{"check":"backup","ok":true,"id":"20261205T154002Z-ed90ba","reason":"pre-upgrade",…}
==> Checking the new release's migrations
==> Running migrations
No pending migrations.
==> Starting the new release
==> Upgraded to 0.15.0
```

The pre-upgrade backup ran as `taxdesk_backup`, with the old image under the new
bundle. The env file was then compared with its earlier copy. With the two added lines
removed and `TAXDESK_IMAGE` set back, its checksum matched exactly, so every earlier
value was unchanged. The mode stayed `-rw-------`.

After the upgrade:

```text
$ … exec app sh -c 'env | cut -d= -f1'
APP_ORIGIN APP_PUBLIC_URL CLIENT_DATA_ENCRYPTION_KEY CLIENT_IDENTIFIER_INDEX_KEY CLIENT_IP_HEADER
DATABASE_POOL_MAX DATABASE_TLS DATABASE_URL DOCUMENT_MAX_UPLOAD_BYTES ENVIRONMENT HOME HOST HOSTNAME
MFA_ENCRYPTION_KEY NODE_ENV NODE_VERSION ONEDRIVE_AUTHORITY ONEDRIVE_CLIENT_ID ONEDRIVE_CLIENT_SECRET
PATH PORT PWD RELEASE_VERSION STORAGE_TOKEN_ENCRYPTION_KEY TAXDESK_MIGRATIONS_DIR TURNSTILE_SECRET_KEY
TURNSTILE_SITE_KEY WEB_DIST_DIR YARN_VERSION
$ … exec app sh -c 'echo "$DATABASE_URL"'      # password masked
postgres://taxdesk_app:***@postgres:5432/taxdesk?sslmode=disable
$ … exec backup sh -c 'echo "$DATABASE_URL"'
postgres://taxdesk_backup:***@postgres:5432/taxdesk?sslmode=disable
$ … exec backup sh -c 'env | cut -d= -f1' | grep -E 'KEY|SECRET|PASSWORD|TOKEN'
BACKUP_ENCRYPTION_KEY BACKUP_S3_ACCESS_KEY_ID BACKUP_S3_SECRET_ACCESS_KEY SMTP_PASSWORD
$ … psql -U taxdesk -c "select rolname, rolsuper, rolcreatedb, rolcreaterole, <tables owned> …"
taxdesk|t|t|t|690
taxdesk_app|f|f|f|0
taxdesk_backup|f|f|f|0
$ curl https://localhost:18443/health
{"environment":"staging","releaseVersion":"0.15.0",…}
```

## 3. Defect found and fixed: doctor's configuration checks

On 0.15.0, `taxdesk doctor` reported:

```text
FAIL  CONFIGURATION      BACKUP_DATABASE_PASSWORD is required
FAIL  APP_CONFIGURATION  APP_DATABASE_PASSWORD is required
OK    APP_SECRETS        The app holds no backup, SMTP, registry or other service secret.
OK    APP_DATABASE_ROLE  The app signs in as a role that is not a superuser, …
```

A container receives its database password only inside `DATABASE_URL`, but the check
run in the container looked for it as a variable of its own. The fix marks the two
passwords `insideDatabaseUrl` in `packages/platform/src/install/settings.ts`, and the
in-container check skips them. `APP_DATABASE_ROLE` already proves that password by
signing in. A new test in `settings.test.ts` builds each container's environment from
`deploy/compose.yml` and runs that container's check against it. It fails without the
fix ("is required") and passes with it. The unit tests had passed the whole env file
to the check, which is why they missed this. Section 6 shows the fix running.

## 4. The app role cannot weaken an append-only guarantee (criterion 3)

The statements below ran on the install's database as the owner after `SET ROLE
taxdesk_app`, so they had exactly the app role's privileges and needed no password:

```text
taxdesk_app=> select current_user, rolsuper …;           taxdesk_app|f
taxdesk_app=> select count(*) from audit_events;          1
taxdesk_app=> ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only;
ERROR:  must be owner of table audit_events
taxdesk_app=> DROP TRIGGER audit_events_append_only ON audit_events;
ERROR:  must be owner of relation audit_events
taxdesk_app=> TRUNCATE audit_events;
ERROR:  permission denied for table audit_events
taxdesk_app=> UPDATE audit_events SET request_id='x';
ERROR:  Table audit_events is append-only
taxdesk_app=> SET session_replication_role = replica;
ERROR:  permission denied to set parameter "session_replication_role"
taxdesk_app=> SELECT count(*) FROM taxdesk_migration_ledger;
ERROR:  permission denied for table taxdesk_migration_ledger
taxdesk_app=> CREATE TABLE probe(id int);
ERROR:  permission denied for schema public
taxdesk_app=> CREATE ROLE probe;
ERROR:  permission denied to create role
```

`packages/database/src/roles.integration.test.ts` runs the same checks for every
trigger in the schema. Its tests also cover `CREATE OR REPLACE` of the trigger
function, `CREATE DATABASE`, default privileges on a table a later migration creates,
and the removal of privileges granted by hand.

## 5. Backup, restore and rollback (criterion 4)

```text
$ taxdesk backup                      # runs as taxdesk_backup
{"check":"backup","ok":true,"id":"20261205T154718Z-8617a7","reason":"manual",…}

$ taxdesk restore --backup 20261205T154718Z-8617a7 --confirm localhost
This REPLACES the database of localhost with the backup, then runs restore-verify.
==> Stopping the app
==> Restoring
{"check":"restore",…,"acceptedAsInSource":["ADMINISTRATOR_SIGN_IN_POSSIBLE"],"ok":true}
==> Restored; restore-verify passed
$ … psql -c "select has_table_privilege('taxdesk_app','audit_events','INSERT'),
             has_table_privilege('taxdesk_app','audit_events','TRUNCATE'),
             pg_has_role('taxdesk_backup','pg_read_all_data','member')"
t|f|t

$ taxdesk rollback --confirm localhost
==> Stopping the app
==> Restoring backup 20261205T154002Z-ed90ba with taxdesk-td015:0.14.0 and verifying it
==> Starting taxdesk-td015:0.14.0
==> Rolled back to taxdesk-td015:0.14.0; restore-verify passed
$ … exec app sh -c 'echo "release $RELEASE_VERSION; $DATABASE_URL"'
release 0.14.0; postgres://taxdesk_app:***@postgres:5432/taxdesk?sslmode=disable
```

The restore ran in the one-off `restore` tool as the owner. The roles were applied
again before the app started. `ADMINISTRATOR_SIGN_IN_POSSIBLE` is accepted because the
source failed it too: this install's administrator had not set up MFA (TD-012
behaviour). After the rollback, the pre-TD-015 image still runs as `taxdesk_app` under
the new bundle, because the roles file does not depend on the image.

After that rollback, the old image's checks expect every setting in their container.
So `doctor` would show `CONFIGURATION` failing, and the backup service would send a
daily alert until the next upgrade. The audit found this by reading the code; it was not
run here. `taxdesk rollback` now warns about it, and `doctor` explains it with
`APP_CHECKS` instead of failing on the missing `app-check` command. Both are
covered by `host-cli.test.ts`: "warns after a rollback to a release made before TD-015,
and not otherwise" and "explains, instead of a bare error, when the installed release
predates the app check".

## 6. Upgrade to the fixed release; doctor (criterion 5)

```text
$ taxdesk upgrade 0.15.1 --unsigned-test-image
==> Applying the database roles
…
==> Upgraded to 0.15.1
$ taxdesk doctor
OK    VERSION        Release 0.15.1.
OK    CONFIGURATION  Every setting the backup service receives is present and valid.
OK    MIGRATIONS     19 applied, 0 pending; head 0019_client_onboarding_and_closing.sql.
FAIL  CERTIFICATE    The certificate expires 2026-12-06T03:17:19.000Z (0 days); alert below 14 days.
OK    LAST_BACKUP    Last uploaded backup 20261205T155825Z-0c18eb finished 0.0 hours ago (pre-upgrade), …
OK    APP_CONFIGURATION  Every setting the app receives is present and valid.
OK    APP_SECRETS        The app holds no backup, SMTP, registry or other service secret.
OK    APP_DATABASE_ROLE  The app signs in as a role that is not a superuser, cannot create databases or roles, does not own the database and owns no object.
```

`CERTIFICATE` fails only because `localhost` gets Caddy's short-lived local
certificate, as in the TD-010 evidence. The failing checks are covered by fixture
tests:

- `config-posture.test.ts`: an app that loads `env_file`, an app given `SMTP_PASSWORD`,
  a backup service given the app's keys, and the app or backup signed in as the owner;
- `database-posture.test.ts`: a role that owns objects, and the install's owner role;
- `taxdesk.test.ts`: `app-check` fails with a withheld secret, a superuser, or an owner;
- `ci:selftest` `APP_WITH_OTHER_SERVICE_SECRET_REJECTED`.

## 7. Gates (criterion 6)

Run against the local disposable database `taxdesk_td015_test`:

```text
$ pnpm test:migrations     Test Files 12 passed (12)   Tests 81 passed (81)
$ pnpm test:api-db         Test Files 56 passed (56)   Tests 656 passed (656)
```

`pnpm test:api-db` migrates as the URL's role, applies `deploy/database-roles.sql`,
then runs all eight PostgreSQL suites as `taxdesk_app_it`.

## Still open

- The vendor staging run with a signed release: upgrade the existing staging install
  and check the `APP_*` lines in `doctor`.
- Product Owner acceptance of ADR 0020.
