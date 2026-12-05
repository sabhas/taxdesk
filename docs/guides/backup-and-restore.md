---
title: Backup and restore runbook
status: accepted
version: 2.0
owners: [engineering, operations]
last_reviewed: 2026-12-05
related:
  - ../adr/0009-data-import-and-independent-backups.md
  - ../adr/0019-per-install-backups.md
  - ./install-and-upgrade.md
  - ./new-firm-onboarding.md
  - administrator-recovery.md
---

# Backup and restore runbook (TD-707, TD-708, TD-012)

Recovery objective: TaxDesk is usable again within **four hours** (RTO) of the decision
to restore. The recovery point is **one day**. There is no point-in-time recovery on a
self-hosted install (ADR 0018 consequences): continuous WAL archiving must be decided
before the first firm stores real data.

## Backup layers

| Layer | What | Where | Checked by |
| --- | --- | --- | --- |
| Daily encrypted export | `pg_dump` custom archive, AES-256-GCM under the install's `BACKUP_ENCRYPTION_KEY`, manifest, recovery snapshot | The install's own S3-compatible bucket, `<prefix>/<environment>/<id>/` | The `backup` service (hourly checks, alerts), `taxdesk doctor` |
| Pre-upgrade export | The same, taken by `taxdesk upgrade` with the app stopped | The bucket, plus a local copy for `taxdesk rollback` | `taxdesk upgrade` stops if it fails |
| Server snapshots | Provider's daily snapshot of the whole server | Server provider | Fleet inventory |

## The backup service

The install's `backup` Compose service ([ADR 0019](../adr/0019-per-install-backups.md))
runs `node /app/platform/taxdesk.js backup-service`. It signs in to PostgreSQL as
`taxdesk_backup`, a role that can read every table and write none, and it receives only
the backup, alert and SMTP settings and `BACKUP_ENCRYPTION_KEY` (TD-015):

1. **Daily at `BACKUP_TIME`** (default 02:00 `Asia/Karachi`). If the server or the
   service was down at that time, the run happens as soon as the service starts again.
   A failed run is retried each hour.
2. Each run reuses the Epic 7 operations code (`ops-cli`): a **recovery snapshot**
   (counts and money totals only), then **`backup-export`** (`pg_dump`, encryption,
   manifest), then uploads three objects under a new, never-reused folder:

   ```text
   <prefix>/<environment>/<YYYYMMDDTHHMMSSZ>-<random>/
     taxdesk-<environment>-<stamp>.dump.enc
     recovery-snapshot.json
     taxdesk-<environment>-<stamp>.manifest.json   (uploaded last: the backup is complete)
   ```

   Every upload sends `If-None-Match: *` and `Content-MD5`. Nothing called "latest" is
   kept in the bucket: the credential cannot overwrite. The latest record lives on the
   server's state volume (`/var/lib/taxdesk/backups/latest.json` and
   `last-success.json`), with local copies of the newest three backups and the newest
   two pre-upgrade backups. The bucket's retention rule prunes old exports.
   The install never deletes.
3. A failed export still uploads its manifest, so the bucket shows the failure.
4. **Every hour** it runs the `doctor` checks and alerts on the configured email or
   webhook channel when one starts failing:

   | Check | Fails when |
   | --- | --- |
   | `LAST_BACKUP` | no successful upload, the latest attempt failed, or the last success is older than 30 h (`BACKUP_MAX_AGE_HOURS`) |
   | `DISK_SPACE` | under 15 % (`ALERT_DISK_MIN_FREE_PERCENT`) or 2 GiB free |
   | `CERTIFICATE` | the edge certificate expires within 14 days (`ALERT_CERT_MIN_DAYS`) or none is served |
   | `MIGRATIONS` | pending, changed, or unknown migrations |
   | `CONFIGURATION` | a setting is missing or invalid |

   Alerts are deduplicated: one when a check starts failing, a reminder every 24 h, one
   when it recovers. An alert that cannot be delivered is retried the next hour. Each
   alert carries check names and details, never a secret.

`sudo taxdesk backup` runs the same job on demand; `sudo taxdesk doctor` shows the same
checks. The manifest format, encryption and verification are unchanged from
[ADR 0009](../adr/0009-data-import-and-independent-backups.md): status and failure
code, times, source PostgreSQL version, migration head and count, release, artifact
name, size, SHA-256, key version, retention. It holds no host, credential or record.

Keep `BACKUP_ENCRYPTION_KEY` (in fact the whole env file) in the offline key store.
Without it the exports cannot be read.

## Restore procedure

Record each step's time in the evidence form below; the clock starts at the decision to
restore.

1. **Declare and freeze.** Record the incident start time (UTC). If the install still
   runs, stop writes: `sudo docker compose -p taxdesk --env-file /opt/taxdesk/taxdesk.env -f /opt/taxdesk/compose.yml stop app`.
2. **Get a server.** Same server if it is healthy. Otherwise provision a new one
   ([install-and-upgrade.md](install-and-upgrade.md) step 1), point DNS at it, and copy
   the **env file from the offline key store** to `/opt/taxdesk/taxdesk.env` (root,
   mode 600). Set `TAXDESK_IMAGE` in it to the release that took the backup, or a
   newer one. Do **not** run `taxdesk install`: it would create a new first
   administrator. `taxdesk restore` starts PostgreSQL itself, and the keys in the env
   file match the backups.
3. **Choose the backup.**
   - Rolling back an upgrade: use `sudo taxdesk rollback` ([install-and-upgrade.md](install-and-upgrade.md) step 5).
   - A backup still on this server: its id is shown by `taxdesk doctor`
     (`LAST_BACKUP`) or recorded in `/opt/taxdesk/state/upgrade.state`.
   - From the bucket: `sudo taxdesk backups` (asks for the **read credential** from the
     offline key store) lists the manifests; pick the newest successful one before the
     incident.
4. **Restore and verify.**

   ```bash
   sudo taxdesk restore --object taxdesk/production/20261205T210000Z-1a2b3c/taxdesk-production-20261205T210000Z.manifest.json
   # or: sudo taxdesk restore --backup 20261205T210000Z-1a2b3c
   ```

   It asks you to type the domain, asks for the read credential (bucket restores),
   stops the app, downloads the manifest, artifact and recovery snapshot, checks the
   artifact's SHA-256 against the manifest, decrypts it with `BACKUP_ENCRYPTION_KEY`,
   **drops and recreates the database**, runs `pg_restore`, deletes the decrypted dump,
   and runs `restore-verify` against the snapshot taken with that backup. These steps
   run in the one-off `restore` tool, which signs in as `taxdesk`, the owner. Only if
   verification passes does it apply the database roles again (`pg_restore
   --no-privileges` leaves the restored database without grants for `taxdesk_app` and
   `taxdesk_backup`) and start TaxDesk. If the roles cannot be applied, the app stays
   stopped: run `taxdesk restore` again. `restore-verify` checks that every committed
   migration is applied with its checksum; the firm is bootstrapped; at least one
   active administrator has MFA; every MFA-enrolled user has a confirmed credential;
   the stored MFA key versions are available; case status matches each case's newest
   history row; every invoice's paid amount equals payments minus reversals; and
   record counts, money totals and case counts by status match the snapshot. A sign-in
   check that the source itself failed (a new install whose administrator has not set
   up MFA yet) is reported as `acceptedAsInSource`. The evidence file is written next
   to the backup on the state volume.

   The scheduled snapshot is taken seconds before `pg_dump` with the app running, so a
   write at 02:00 can make the counts differ by one. Pre-upgrade backups are taken with
   the app stopped and always match exactly.
5. **Image version.** Restore with the release that took the backup (the manifest's
   `source.releaseVersion` and `migrationHead`). After that, upgrade as usual.

   If the restore stops with "The backup file does not match its manifest", someone
   wrote a new version over that object. On an object-locked bucket the original
   version is still there: download it with the bucket's console or a read credential,
   and restore it with the manual steps below.
6. **Functional check.** Sign in as an administrator with MFA; open a client (masked
   identifiers show), a case (status and history), an invoice (balance and payments)
   and a document (opens from storage). Run `sudo taxdesk doctor`. For vendor
   staging, also run `pnpm ci:staging-smoke` against it.
7. **Reopen** and record the recovery time.

Documents live in OneDrive, not PostgreSQL, so a database restore does not restore
files. Run storage reconciliation after a restore to flag any document whose provider
item no longer exists.

### Manual restore (if the CLI cannot be used)

From any machine with Docker and the TaxDesk image:

```bash
docker run --rm -e BACKUP_ENCRYPTION_KEY -v "$PWD:/work" <image> \
  node /app/platform/ops-cli.js backup-verify --manifest /work/<file>.manifest.json --artifact /work/<file>.dump.enc --max-age-hours 99999
docker run --rm -e BACKUP_ENCRYPTION_KEY -v "$PWD:/work" <image> \
  node /app/platform/ops-cli.js backup-decrypt --in /work/<file>.dump.enc --out /work/restore.dump
pg_restore --no-owner --no-privileges --exit-on-error -d <database URL> restore.dump
DATABASE_URL=<database URL> node /app/platform/ops-cli.js restore-verify --expected recovery-snapshot.json
```

`BACKUP_ENCRYPTION_KEY` comes from the environment of the command, never the command
line. Restore as the owner (`taxdesk`), then apply `database-roles.sql` before starting
the app, as `taxdesk` does (`apply_database_roles` in `deploy/taxdesk`): without it the
app's role has no privileges on the restored tables. Delete `restore.dump` once the
restore is verified.

## Restore rehearsal (TD-708)

Rehearse on a **disposable install** (its own server or Compose project, never the
firm's live install) before launch and then quarterly: restore the newest backup from
the bucket with `taxdesk restore --object …` and keep the `restore-verify` output.

### Evidence form

| Field | Value |
| --- | --- |
| Rehearsal date | |
| Install restored from | |
| Backup (bucket key or local id) | |
| Incident start (UTC) | |
| Restore complete (UTC) | |
| `restore-verify` result | |
| Administrator MFA sign-in on restored copy | ☐ |
| Client / case / invoice / document spot checks | ☐ |
| Within four-hour RTO | ☐ |
| Performed by | |
| Reviewed by | |

The local demonstration of this procedure (a restore from an object-locked MinIO bucket
into a fresh disposable project) is recorded in
[`td-010-012-operator-cli.md`](../product/evidence/td-010-012-operator-cli.md).
