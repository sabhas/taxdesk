---
title: "ADR 0020: Least privilege on installs"
status: proposed
version: 1.0
owners: [product, engineering]
last_reviewed: 2026-12-05
related:
  - ./0018-self-hosted-distributable-deployment.md
  - ./0019-per-install-backups.md
  - ../product/prd/epic-00-foundation-and-platform.md
  - ../technical/environments.md
  - ../guides/install-and-upgrade.md
---

# ADR 0020: Least privilege on installs

Status is `proposed` until the Product Owner accepts TD-015 in Sprint Review. It adds to
[ADR 0018](0018-self-hosted-distributable-deployment.md) and changes none of its
decisions. Decision 8 of ADR 0018 stands: each install has one root-only env file that
the installer generates.

## Context

On managed PostgreSQL, TD-006 had the API connect as a non-owner, least-privilege role,
and `ci:db-posture` proved it. The self-hosted install (ADR 0018, TD-009 to TD-014) lost
both properties:

- The `app` and `backup` containers loaded the whole env file. The web-facing app held
  the backup target, SMTP and registry credentials, the alert webhook and
  `BACKUP_ENCRYPTION_KEY`. It needs none of them.
- Every container connected as `taxdesk`, the `POSTGRES_USER` of the `postgres:17`
  image. That role is a superuser and owns every table. A flaw in the app could
  therefore drop or disable the triggers that keep audit events, case status history
  and finalized invoices, payments and reversals unchangeable, or change the schema.

The `/verify-epic` audit of Epic 0 raised this. The Product Owner added TD-015 and made
it a condition for the first firm storing real data.

## Decisions

1. **No container loads the env file.** `deploy/compose.yml` passes each container the
   settings it uses, by name, interpolated from the env file that Compose reads with
   `--env-file`. One table, `SETTINGS` in
   `packages/platform/src/install/settings.ts`, records which containers receive each
   setting (`receivedBy`). The app receives the four app encryption keys, Turnstile,
   OneDrive, the upload limit, `APP_ORIGIN`, `DATABASE_POOL_MAX` and its own database
   password. The backup service receives the backup target, alert and SMTP settings,
   `BACKUP_ENCRYPTION_KEY` and its own database password. The registry token and the
   owner password stay with the `taxdesk` command and Compose.
2. **We keep one env file and do the split in `compose.yml`.** The alternative was to
   write one env file per service from the master file. We rejected it for three
   reasons. Derived files can drift from the master when an operator edits a value. A
   rollback runs an older image under the newer bundle, and per-service files would
   need the new image to regenerate them. Compose's `env_file` also offers no way to
   check statically what a container receives. With the split in `compose.yml`,
   `ci:config-posture` can check every service.
3. **Three database roles.**
   - `taxdesk`, the image's `POSTGRES_USER`, owns the database. Only the one-off
     `migrate` tool (migrations, `auth:bootstrap`, `auth:recover`) and `restore` tool
     (`taxdesk restore`, `rollback`) sign in as it. Both are in the Compose profile
     `tools`, so `up` never starts them.
   - `taxdesk_app` is the API's role. It is a login role that is not a superuser, has
     no `CREATEDB`, `CREATEROLE`, `REPLICATION` or `BYPASSRLS`, and owns nothing. It
     has `SELECT`, `INSERT`, `UPDATE`, `DELETE` on the application tables and
     `USAGE`, `SELECT` on sequences. It has no `TRUNCATE` (which skips row triggers),
     `TRIGGER` or `REFERENCES`, and no access to `taxdesk_migration_ledger`. Default
     privileges give tables a later migration creates the same row privileges.
   - `taxdesk_backup` is a member of `pg_read_all_data` and nothing else. It is enough
     for `pg_dump`, the recovery snapshot and `doctor`.
4. **The roles live in a bundle file the host applies.** `deploy/database-roles.sql` is
   idempotent and runs in one transaction. `taxdesk` sends it, with the role
   passwords, on `psql`'s standard input through the `postgres` container. It does this
   after every migration run and after every restore, because `pg_restore
   --no-privileges` leaves a restored database without grants. It does not depend on
   the TaxDesk image, so a rollback to a release made before TD-015 still gets the
   roles. A migration could not hold the role passwords, and roles belong to the whole
   PostgreSQL cluster, not one database. The file also removes any privilege or
   membership granted by hand.
5. **Existing installs are upgraded in place.** `APP_DATABASE_PASSWORD` and
   `BACKUP_DATABASE_PASSWORD` are generated settings. `taxdesk upgrade` adds them to an
   install made before TD-015, without changing any other value. It does so only after
   the new release's signature verifies, and it applies the roles before stopping the
   app. Other commands refuse to run on such an install and ask for the upgrade.
6. **The rules are checked in three places.**
   - `ci:config-posture` fails when the `app` or `backup` service loads an `env_file`,
     or would receive another service's secret (`SERVICE_SECRETS_SCOPED`). It also
     fails when either signs in as the owner (`SERVICE_DATABASE_ROLES`).
   - `ci:db-posture` and `taxdesk doctor` fail when the app's role is a superuser, owns
     the database or owns any object (`DATABASE_ROLE_OWNS_NO_OBJECTS`).
     `taxdesk doctor` runs its `APP_*` checks in a one-off `app` container, so it sees
     what the app sees.
   - `pnpm test:api-db` runs every API PostgreSQL suite as an application role created
     by the same file.

## Consequences

- A flaw in the web-facing app can no longer read the backup or alert credentials, and
  it cannot weaken an append-only or immutability trigger, change the schema, create
  roles or truncate a table.
- A flaw in the backup service can read every row, which it must do to back them up. It
  cannot write any.
- The `taxdesk` owner role is still a superuser inside the install's PostgreSQL. Only
  the operator's one-off tools use it, and the database has no published port.
- An API feature that needs a new kind of privilege fails in `pnpm test:api-db` first.
  Examples are `TRUNCATE`, a temporary table that outlives a transaction, or a function
  that only the owner may run. Change `database-roles.sql` in the same change.
- A rollback from the first TD-015 upgrade returns to an image whose own checks expect
  every setting. It still runs least-privilege under the new bundle, but its
  `CONFIGURATION` check fails, and the backup service alerts on it daily until the next
  upgrade. `taxdesk rollback` warns about this, and `doctor` explains it
  (`APP_CHECKS`) instead of failing on a command the old image lacks. We accept this
  over giving the old image the full env file again.
- The env file grows by two generated passwords. Operators copy it to the offline key
  store again after the upgrade that adds them.
- The one-day recovery point is not affected; continuous WAL archiving is still
  undecided ([ADR 0019](0019-per-install-backups.md)).
