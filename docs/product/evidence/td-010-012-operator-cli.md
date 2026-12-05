---
title: TD-010, TD-011, TD-012 operator CLI evidence
status: accepted
version: 1.0
owners: [engineering]
last_reviewed: 2026-12-05
related:
  - ../prd/epic-00-foundation-and-platform.md
  - ../../adr/0018-self-hosted-distributable-deployment.md
  - ../../adr/0019-per-install-backups.md
  - ../../guides/install-and-upgrade.md
  - ../../guides/backup-and-restore.md
---

# TD-010 to TD-012 operator CLI evidence

Recorded 2026-12-05 on a developer Mac (Apple silicon, Docker Desktop) from the working
tree. Everything ran locally. No firm server, real bucket, registry or client data was
used. Keys, passwords and bucket credentials were generated for the run, kept in files
with mode 600, and deleted with the stacks. Output is trimmed to the relevant lines.
Long JSON lines are shortened with `…`. Nothing else is edited.

## Setup

- Images `taxdesk-td010:0.10.0` to `0.10.3` were built from the working tree with
  `docker build`. 0.10.1 adds a probe migration `0020`. 0.10.2 adds `0021` (valid)
  and `0022` (`SELECT 1/0`), both in its manifest. 0.10.3 carries a `0021` file that is
  not in its manifest. None of them is signed.
- The backup target was MinIO (`bitnamilegacy/minio`; the `minio/minio` image could not
  be pulled) on a private Docker network. Bucket `firm-backups` was created with object
  lock (COMPLIANCE, 35 days, versioning on). User `uploader` has a policy with
  `s3:PutObject` only. User `restorer` has `GetObject` and `ListBucket`.
- A small Node HTTP server on the same network received the webhook alerts.
- `TAXDESK_HOME` was a scratch copy of `deploy/` with a `VERSION` file.
  `TAXDESK_PROJECT=taxdesk-td010`. A local Compose override published Caddy on
  127.0.0.1:18080/18443 and attached the `backup` service to the MinIO network.
- Turnstile used Cloudflare's documented always-pass test keys.

Because the images are unsigned, `install` and the positive `upgrade` runs used the
test-only `--unsigned-test-image` flag with `TAXDESK_ALLOW_UNSIGNED_TEST_IMAGES=1`. The
refusal runs in section 4 show that the production path does not accept them.

## 1. TD-010: install end to end

```text
$ TAXDESK_ALLOW_UNSIGNED_TEST_IMAGES=1 taxdesk install --non-interactive --unsigned-test-image
Wrote …/home/taxdesk.env. Copy it to the offline key store now: losing a key loses the data it protects.
==> Starting PostgreSQL
==> Running database migrations
Applied 19 migration(s).
==> First administrator
==> Creating the first administrator
==> Starting TaxDesk
==> First backup
{"check":"backup","ok":true,"id":"20261205T051715Z-70f89d","reason":"install",…,"target":{"bucket":"firm-backups","prefix":"taxdesk/staging/20261205T051715Z-70f89d/",…}}
==> Checking the backup credential cannot delete
{"check":"check-target","ok":true,"uploaded":true,"deleteRefused":true,"detail":"Upload succeeded; delete was refused (HTTP 403)."}
==> TaxDesk is installed
First administrator invitation
  Open https://localhost/ and sign in with the username "td010admin" and the
  first password agreed with your operator. TaxDesk then asks you to set up
  two-step sign-in (MFA) …
```

The first run stopped at `auth:bootstrap`: the password confirmation line reached
readline before the second prompt and was dropped. `deploy/taxdesk` now sends the
confirmation after a short pause. The second `taxdesk install` resumed without changing
anything already done:

```text
==> Resuming: …/taxdesk.env exists, so settings and keys are kept as they are
No pending migrations.
```

The env file was written by the image as `-rw-------` and holds 24 settings. A search
of every log for the admin password, the S3 secret, `POSTGRES_PASSWORD`,
`MFA_ENCRYPTION_KEY`, `BACKUP_ENCRYPTION_KEY` and `CLIENT_DATA_ENCRYPTION_KEY` found
nothing.

The first administrator signed in through Caddy, using the API calls the web app makes:

```text
login: 200 mfa_enrollment_required
mfa enroll: 200 secret issued (not shown)
mfa confirm: 200 10 recovery codes issued (not shown)
second login: 200 mfa_required
mfa challenge: 200 authenticated
```

`taxdesk doctor`:

```text
OK    SERVICE_APP       running
OK    SERVICE_POSTGRES  running
OK    SERVICE_CADDY     running
OK    SERVICE_BACKUP    running
OK    APP_HEALTH        healthy
OK    VERSION        Release 0.10.0.
OK    CONFIGURATION  Every setting in the env file is present and valid.
OK    MIGRATIONS     19 applied, 0 pending; head 0019_client_onboarding_and_closing.sql.
OK    DISK_SPACE     194.8 GiB free of 200.4 GiB (97%); alert below 15% or 2 GiB.
FAIL  CERTIFICATE    The certificate expires 2026-12-05T17:17:14.000Z (0 days); alert below 14 days.
OK    LAST_BACKUP    Last uploaded backup 20261205T051715Z-70f89d finished 0.0 hours ago (install), …
doctor exit=1
```

The `CERTIFICATE` failure is expected. Caddy's local CA issues 12-hour certificates for
`localhost`. It shows that the check reads the certificate served by the edge and fails
under the threshold.

### Provisioning (`infra/provision.sh`) in `ubuntu:24.04`

The script was run three times in a privileged `ubuntu:24.04` container (no systemd),
with a throwaway ed25519 key and `--edge-mode cloudflare`. See section 7 for the output.

## 2. TD-012: backups, target protection, alerts

```text
$ taxdesk backup
{"check":"backup","ok":true,"id":"20261205T051803Z-4765fa","reason":"manual",…,"target":{"bucket":"firm-backups","prefix":"taxdesk/staging/20261205T051803Z-4765fa/",…}}
backup exit=0
```

The install credential (`uploader`) was then used directly with `mc`:

```text
$ mc rm up/firm-backups/…/taxdesk-staging-20261205T051803Z.dump.enc
mc: <ERROR> Failed to remove `…`. Insufficient permissions to access this path …
$ mc ls up/firm-backups/
mc: <ERROR> Unable to list folder. Access Denied.
$ echo tampered | mc pipe up/firm-backups/…/taxdesk-staging-20261205T051803Z.dump.enc
 0 B / ? 9 bytes -> `up/firm-backups/…`
$ mc ls --versions t/firm-backups/…   # admin view
[2026-12-05 05:18:49 UTC]     9B … v2 PUT taxdesk-staging-20261205T051803Z.dump.enc
[2026-12-05 05:18:03 UTC] 223KiB … v1 PUT taxdesk-staging-20261205T051803Z.dump.enc
$ mc rm --version-id <v1> up/…   # install credential
mc: <ERROR> Failed to remove … Insufficient permissions …
$ mc rm --version-id <v1> t/…    # bucket administrator
mc: <ERROR> … is WORM protected and cannot be overwritten
$ mc retention info --version-id <v1> t/…
Mode    : COMPLIANCE, expiring in 34 days
```

A forced overwrite, which the install itself never sends because it uses
`If-None-Match: *` with fresh keys, only adds a version. The original stays locked, and
`taxdesk restore` refuses the tampered version because its SHA-256 does not match the
manifest. Deleting is refused to the install credential and, under the lock, to the
bucket administrator too.

Alerts went to the webhook. The backup service started, took its catch-up run and
alerted on the local certificate:

```text
{"level":"info","event":"backup-service.started","backupTime":"02:00","timeZone":"Asia/Karachi"}
{"level":"info","event":"backup.succeeded","id":"20261205T051709Z-2573bc",…}
{"level":"info","event":"alert.sent","channel":"webhook","alerts":["failing:CERTIFICATE"]}
```

Next, a failed backup with MinIO stopped, and then the recovery. The service was
restarted to run its check now instead of waiting for the hourly tick:

```text
$ docker stop taxdesk-td010-minio; taxdesk backup
{"check":"backup","ok":false,"id":"20261205T051818Z-fd2ef8","reason":"manual","failedStage":"upload","failureCode":"TypeError",…}
backup exit=1
POST /alerts {"source":"taxdesk","install":"localhost",…,"subject":"[TaxDesk localhost] Problem: LAST_BACKUP","text":"…FAILING  LAST_BACKUP: The latest backup 20261205T051818Z-fd2ef8 failed at upload (TypeError). …"}
$ docker start taxdesk-td010-minio; taxdesk backup
"ok":true,"id":"20261205T051831Z-10c1a3"
POST /alerts {…,"subject":"[TaxDesk localhost] Recovered: LAST_BACKUP",…}
```

After this run, an unreachable target is reported as `TARGET_UNREACHABLE` rather than
`TypeError`. The alert bodies hold check names and details only.

## 3. TD-011: upgrade

```text
$ TAXDESK_ALLOW_UNSIGNED_TEST_IMAGES=1 taxdesk upgrade 0.10.1 --unsigned-test-image
WARNING: TEST ONLY: the signature of taxdesk-td010:0.10.1 was NOT verified.
==> Stopping the app for the upgrade (requests fail until it is back)
==> Pre-upgrade recovery snapshot and encrypted backup
{"check":"backup","ok":true,"id":"20261205T052010Z-67670d","reason":"pre-upgrade",…}
==> Checking the new release's migrations
==> Running migrations
Applying migration 0020_td010_upgrade_probe.sql
==> Starting the new release
==> Upgraded to 0.10.1
exit=0
$ cat state/upgrade.state
PREVIOUS_IMAGE=taxdesk-td010:0.10.0  BACKUP_ID=20261205T052010Z-67670d  PHASE=completed …
$ curl -k https://localhost:18443/health
{"environment":"staging","releaseVersion":"0.10.1",…}
```

0.10.3 has a migration file missing from its manifest. The upgrade failed before any
migration ran and reverted by itself:

```text
Unrecorded migration(s): 0021_td010_unlisted.sql. …
WARNING: returning to the previous image taxdesk-td010:0.10.1 (no migration has run).
ERROR: upgrade failed before any migration ran; taxdesk-td010:0.10.1 is running again.
exit=1   PHASE=reverted   TAXDESK_IMAGE=taxdesk-td010:0.10.1   /health releaseVersion 0.10.1
```

## 4. Signature refusal (production path)

```text
$ taxdesk upgrade 0.10.1          # TAXDESK_COSIGN = real cosign v3.1.6 (container)
ERROR: the signature of taxdesk-td010:0.10.1 did not verify. Nothing was changed.
exit=1
$ taxdesk upgrade 0.10.1 --unsigned-test-image    # without TAXDESK_ALLOW_UNSIGNED_TEST_IMAGES
ERROR: --unsigned-test-image is for local tests only and needs TAXDESK_ALLOW_UNSIGNED_TEST_IMAGES=1. …
exit=1
TAXDESK_IMAGE=taxdesk-td010:0.10.0   (unchanged)
```

Here cosign failed because the local image has no registry and no signature. The
signature-mismatch case is also covered by the bash test with a fake cosign
(`host-cli.test.ts`). A positive verify of a real signed release needs the TD-013
release workflow to publish one.

## 5. TD-011: failing migration, then rollback

```text
$ taxdesk upgrade 0.10.2 --unsigned-test-image
{"check":"backup","ok":true,"id":"20261205T052044Z-05b805","reason":"pre-upgrade",…,"migrationHead":"0020_td010_upgrade_probe.sql"}
Applying migration 0021_td010_partial.sql
Applying migration 0022_td010_broken.sql
MigrationExecutionError [MIGRATION_EXECUTION_FAILED]: Migration "0022_td010_broken.sql" failed and was rolled back: division by zero
ERROR: a migration failed. The app is stopped so no data is written to a half-migrated database.
Run: taxdesk rollback   (restores backup 20261205T052044Z-05b805 and taxdesk-td010:0.10.1)
exit=1
$ taxdesk doctor
FAIL  SERVICE_APP     not running
FAIL  MIGRATIONS     21 applied, 1 pending (first 0022_td010_broken.sql).
FAIL  UPGRADE         upgrade to 0.10.2 stopped at migration-failed; run taxdesk rollback
$ echo yes | taxdesk rollback
ERROR: not confirmed; nothing was changed.
exit=1
$ echo localhost | taxdesk rollback
==> Restoring backup 20261205T052044Z-05b805 with taxdesk-td010:0.10.1 and verifying it
{"check":"restore","id":"20261205T052044Z-05b805","verify":{"check":"restore-verify","ok":true,"checks":[
 SCHEMA_MATCHES_RELEASE "All 20 committed migrations are applied with matching checksums.",
 FIRM_BOOTSTRAPPED, ADMINISTRATOR_SIGN_IN_POSSIBLE "1 active administrator(s) with MFA.",
 MFA_CREDENTIALS_PRESENT, MFA_KEY_AVAILABLE, CASE_STATUS_CONSISTENT, BALANCES_CONSISTENT,
 RECORD_COUNTS_MATCH "Counts match the source snapshot for 16 tables.",
 FINANCIAL_TOTALS_MATCH, CASE_STATUS_COUNTS_MATCH — all passed],"failed":[]},"acceptedAsInSource":[],"ok":true}
==> Rolled back to taxdesk-td010:0.10.1; restore-verify passed
exit=0   PHASE=rolled-back   /health releaseVersion 0.10.1
$ taxdesk doctor
… MIGRATIONS     20 applied, 0 pending; head 0020_td010_upgrade_probe.sql.   (only CERTIFICATE fails, as above)
```

The half-applied `0021` was removed by the restore. The schema is back to exactly the
pre-upgrade head.

## 6. TD-012: restore from the bucket into a fresh project

A new Compose project, `taxdesk-td010-restore`, was set up with a copy of the bundle
and the env file and its own ports (28443). No `install` was run in it. The read
credential was supplied in the environment.

```text
$ taxdesk backups
{"key":"taxdesk/staging/20261205T052114Z-68b569/taxdesk-staging-20261205T052114Z.manifest.json","size":806,…}]}
$ taxdesk restore --object taxdesk/staging/20261205T052114Z-68b569/taxdesk-staging-20261205T052114Z.manifest.json --confirm localhost
==> Restoring
{"check":"restore","id":"20261205T052114Z-68b569","verify":{"check":"restore-verify","ok":true,…,"failed":[]},"acceptedAsInSource":[],"ok":true}
==> Restored; restore-verify passed
exit=0
$ curl -k https://localhost:28443/health
{"environment":"staging","releaseVersion":"0.10.1",…}
restored install login: 200 mfa_required
```

## 7. TD-010: provisioning run three times

The first attempt stopped at `sshd -t` with "Missing privilege separation directory:
/run/sshd". Ubuntu 24.04 starts sshd by socket activation, so that directory may not
exist yet. The script now creates it before the test. A rejected file is also removed,
so the next run tests it again. A fresh container then gave:

```text
### run 1  (--edge-mode cloudflare --deploy-user taxdesk --ssh-key "<throwaway ed25519>")
changed   install ca-certificates curl gnupg ufw unattended-upgrades openssh-server sudo iptables
changed   create user taxdesk
changed   /etc/sudoers.d/90-taxdesk-deploy
changed   add the operator key to /home/taxdesk/.ssh/authorized_keys
changed   /etc/ssh/sshd_config.d/10-taxdesk.conf
changed   /etc/apt/apt.conf.d/20auto-upgrades
changed   add Docker's apt repository (key fingerprint 9DC858229FC7DD38854AE2D88D81803C0EBFCD88)
changed   install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
changed   /etc/docker/daemon.json
changed   install cosign v3.1.6 (pinned sha256)
changed   ufw rules for edge mode cloudflare
changed   DOCKER-USER edge rules (cloudflare) in /etc/ufw/after*.rules
changed   create /opt/taxdesk … compose.yml, caddy/*, taxdesk, link /usr/local/bin/taxdesk
23 changed, 1 already as required.
### run 2 (same arguments)
0 changed, 24 already as required.
### run 3 (--edge-mode direct --check)
would     ufw rules for edge mode direct
would     DOCKER-USER edge rules (direct) in /etc/ufw/after*.rules
2 changed, 22 already as required (check only).
### state
ufw: 22/tcp ALLOW Anywhere; 80,443/tcp and 443/udp ALLOW only from Cloudflare ranges
DOCKER-USER block: RELATED,ESTABLISHED RETURN, then RETURN per Cloudflare range
sshd drop-in: PasswordAuthentication no, KbdInteractiveAuthentication no, PermitRootLogin no
cosign GitVersion v3.1.6; Docker Compose v5.8.1
/usr/local/bin/taxdesk -> /opt/taxdesk/taxdesk; authorized_keys 600 taxdesk
```

A container has no systemd and no kernel firewall of its own. The ufw and sshd reloads
and the real packet filtering were not exercised. Confirm them on the first real server
(UAT TD-010 scenarios).

## Automated tests

- `pnpm --filter @taxdesk/platform test`: the install modules pass 97 tests across 11
  files, including the operations tests. They cover settings and the env file, S3
  SigV4 against the AWS documented vectors, SMTP STARTTLS and AUTH, alert
  deduplication, the schedule, the backup job and restore, the checks and the service
  loop.
- `host-cli.test.ts` runs `deploy/taxdesk` with a fake `docker` and a fake `cosign`. It
  covers 11 cases:
  - a refused signature
  - the test flag without its variable
  - a bad version
  - a failed pre-upgrade backup
  - auto-revert
  - a failed migration
  - the success order
  - a failed health check
  - the rollback confirmation
  - rollback success
  - a failed restore
- shellcheck (`koalaman/shellcheck:stable`) is clean for `deploy/taxdesk` and
  `infra/provision.sh`.
