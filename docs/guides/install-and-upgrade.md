---
title: Install and upgrade guide
status: accepted
version: 2.0
owners: [engineering, operations]
last_reviewed: 2026-12-05
related:
  - ../adr/0018-self-hosted-distributable-deployment.md
  - ../adr/0019-per-install-backups.md
  - ./new-firm-onboarding.md
  - ./backup-and-restore.md
  - ./release.md
  - ../technical/environments.md
---

# Install and upgrade guide (TD-010, TD-011)

Each firm's TaxDesk is one install: one Ubuntu 24.04 LTS server running one Docker
Compose project (`app`, `postgres` 17, `caddy`, `backup`). The vendor's staging is an
ordinary install too. This guide replaces the Cloudflare staging deployment guide;
nothing is deployed from CI ([ADR 0018](../adr/0018-self-hosted-distributable-deployment.md)).

Before an install, collect everything in the
[new-firm onboarding runbook](new-firm-onboarding.md): server, domain, edge mode,
backup bucket and upload-only credential, Turnstile widget, image pull token and the
Entra redirect URI.

## The `taxdesk` command

`taxdesk` (installed to `/usr/local/bin/taxdesk`, bundle in `/opt/taxdesk`) is a bash
script. The logic that needs tests runs inside the image
(`node /app/platform/taxdesk.js`), so the server needs only Docker and cosign.

| Command | What it does |
| --- | --- |
| `sudo taxdesk install` | Asks for the settings, generates every key, writes `/opt/taxdesk/taxdesk.env` (root, mode 600), starts the stack, runs the migrations and `auth:bootstrap`, takes the first backup, prints the first administrator invitation. |
| `sudo taxdesk doctor` | Version, configuration, migration status, disk space, certificate expiry, last backup, running services. Exits non-zero on any failure. |
| `sudo taxdesk backup` | Runs the encrypted backup now and uploads it to the install's bucket. |
| `sudo taxdesk upgrade <version>` | Verifies the signature, backs up, migrates, replaces the app, waits for `/health`. |
| `sudo taxdesk rollback` | After confirmation, restores the pre-upgrade backup and the previous image, then runs `restore-verify`. |
| `sudo taxdesk restore --backup <id>` or `--object <key>` | Restores a backup from this server or from the bucket ([backup-and-restore.md](backup-and-restore.md)). |
| `sudo taxdesk backups` | Lists backups in the bucket (asks for a read credential). |
| `sudo taxdesk check-target` | Proves the install credential can upload but not delete. |
| `sudo taxdesk alert-test` | Sends a test alert on the configured email or webhook channel. |
| `sudo taxdesk version` / `logs` | Configured and running versions; recent container logs. |

No command prints a secret. Secrets are typed with echo off (`read -s`) and reach
containers through the environment of one command, never through arguments.

## 1. Provision the server

Create an Ubuntu 24.04 LTS server. Either paste `infra/cloud-init.yaml` (with its three
placeholders filled in) as the server's user data and copy the bundle to `/tmp`, or copy
the release bundle and run the script yourself:

```bash
scp taxdesk-<version>-bundle.tar.gz root@<server>:/root/
ssh root@<server>
mkdir taxdesk-bundle && tar -xzf taxdesk-<version>-bundle.tar.gz -C taxdesk-bundle
cd taxdesk-bundle
./infra/provision.sh --edge-mode direct --deploy-user taxdesk --ssh-key "ssh-ed25519 AAAA… operator@vendor"
```

`provision.sh` sets up, in order: base packages; the `taxdesk` deploy user with your
key and `sudo`; SSH by key only with root login disabled (skipped until the deploy user
has a key, so you cannot lock yourself out); automatic security updates; Docker Engine
and the Compose plugin from Docker's apt repository (signing-key fingerprint pinned);
cosign v3.1.6 pinned by SHA-256; the firewall; and the bundle in `/opt/taxdesk` with
`/usr/local/bin/taxdesk`.

Firewall by edge mode:

| Edge mode | Firewall |
| --- | --- |
| `direct` | SSH; 80/443 from anywhere. |
| `cloudflare` | SSH; 80/443 only from Cloudflare's ranges, the same list Caddy trusts (`deploy/caddy/cloudflare-ips.caddy`). |

Docker-published ports bypass ufw's own rules, so the script also writes the edge
restriction into the `DOCKER-USER` chain (a managed block in `/etc/ufw/after.rules`
and `after6.rules`).

The script is idempotent. Run it again any time, for example after unpacking a newer
bundle: the summary then reads `0 changed`. `--check` reports what would change and
changes nothing. Log in as `taxdesk` with your key from now on.

## 2. Install

```bash
sudo taxdesk install
```

It asks for:

1. **Release:** repository (`owner/taxdesk`), image repository, version (default from the
   bundle's `VERSION` file), environment (`production`, or `staging` for vendor staging),
   registry user name and the image pull token (hidden).
2. **Domain and edge:** hostname, `direct` or `cloudflare`, Let's Encrypt contact email.
3. **Backup target:** endpoint, region, bucket, folder, path-style, access key id, secret
   (hidden), daily backup time (default 02:00 firm time).
4. **OneDrive:** application (client) id, client secret (hidden, optional), tenant segment.
5. **Turnstile:** site key and secret key (hidden).
6. **Alerts:** `email` (recipients, SMTP host, port, `starttls` or `tls`, user, password
   hidden, from address) or `webhook` (https URL, hidden).
7. **First administrator:** firm name, username, display name, then the first password
   (typed into the bootstrap prompt, not shown).

Then it:

- verifies the release signature with cosign and pins the image by digest;
- generates the database password and every encryption key (`MFA_ENCRYPTION_KEY`,
  `CLIENT_DATA_ENCRYPTION_KEY`, `CLIENT_IDENTIFIER_INDEX_KEY`,
  `STORAGE_TOKEN_ENCRYPTION_KEY`, `BACKUP_ENCRYPTION_KEY`) and writes
  `/opt/taxdesk/taxdesk.env`, root-owned, mode 600. **Copy the file to the offline key
  store now.** Losing a key loses the data it protects;
- starts PostgreSQL, runs the migrations in a one-off container, runs `auth:bootstrap`;
- starts the stack and waits for `/health`;
- takes the first backup and checks the credential cannot delete;
- prints the **first administrator invitation**: the address and username to send to the
  firm's administrator. It holds no password. On first sign-in TaxDesk requires MFA
  setup.

If a step fails, fix the cause and run `sudo taxdesk install` again. An existing env
file is never replaced, so the keys stay the same, and finished steps are skipped
(migrations are idempotent and bootstrap is skipped once an administrator exists).

Scripted installs (vendor automation, tests) can pass every answer as
`TAXDESK_INSTALL_<SETTING>` environment variables with `--non-interactive`. The first
password is then `TAXDESK_INSTALL_ADMIN_PASSWORD`, and it reaches the bootstrap prompt
on stdin.

## 3. Check the install

```bash
sudo taxdesk doctor
```

```text
OK    SERVICE_APP             running
…
OK    VERSION         Release 1.4.0.
OK    CONFIGURATION   Every setting in the env file is present and valid.
OK    MIGRATIONS      20 applied, 0 pending; head 0020_….sql.
OK    DISK_SPACE      61.2 GiB free of 75.0 GiB (82%); alert below 15% or 2 GiB.
OK    CERTIFICATE     The certificate expires 2027-03-05T… (89 days); alert below 14 days.
OK    LAST_BACKUP     Last uploaded backup 20261205T… finished 0.1 hours ago (install), …
```

Any `FAIL` line makes `doctor` exit 1. The backup service runs the same checks every
hour and sends an alert when one starts failing, a reminder every 24 hours while it
keeps failing, and a notice when it recovers. Run `sudo taxdesk alert-test` once after
install. Add the install to the fleet inventory
([fleet-inventory-template.md](fleet-inventory-template.md)) and to the vendor's
external `/health` uptime check.

## 4. Upgrade

Upgrade vendor staging to the release candidate first, then firms to the promoted
release ([release.md](release.md)). Schedule firm upgrades outside working hours: the
app is stopped from the backup until the new release is healthy.

1. Unpack the new bundle and run `sudo ./infra/provision.sh --edge-mode <mode>` from it.
   That updates `/opt/taxdesk/compose.yml`, the Caddy files and `taxdesk` itself, and
   changes nothing else.
2. Run:

   ```bash
   sudo taxdesk upgrade 1.5.0
   ```

| Step | On failure |
| --- | --- |
| 1. `cosign verify` (keyless: GitHub OIDC issuer, exact identity `https://github.com/<TAXDESK_RELEASE_REPO>/.github/workflows/release.yml@refs/tags/v<version>`, so a signature from another tag or workflow is refused) and pin the digest | Refuses. Nothing changed. |
| 2. Pull `<TAXDESK_IMAGE_REPOSITORY>:<version>@sha256:…` | Stops. Nothing changed. |
| 3. Stop `app` and `backup`; take a recovery snapshot and an encrypted backup, uploaded to the bucket | Restarts the current release; nothing changed. |
| 4. New image: `migrate.js verify` and `status` | Returns to the previous image automatically (no migration ran). |
| 5. New image: `migrate.js up` (one-off container) | Leaves the app stopped and tells you to run `taxdesk rollback`. |
| 6. Replace `app` and `backup`; wait for `/health` (180 s) | Tells you to run `taxdesk rollback`. |

From step 3 until migrations start, any other failure or an interrupt (Ctrl-C, a
`TERM` signal) also returns to the previous image and starts it, records the phase
`reverted`, and exits with an error. Once migrations start, the recovery is
`taxdesk rollback`.

The state of the last upgrade (target, previous image, backup id, phase) is kept in
`/opt/taxdesk/state/upgrade.state`, and every step is logged in
`/opt/taxdesk/state/history.log`. `taxdesk doctor` reports an upgrade that stopped
part-way.

## 5. Roll back

```bash
sudo taxdesk rollback
```

It shows what will happen, then asks you to type the domain. It then stops the app,
switches to the previous image, drops and recreates the database, restores the
pre-upgrade backup with `pg_restore`, and runs `restore-verify` against the recovery
snapshot taken with that backup: schema, record counts, money totals, case status and
integrity. Only if verification passes does it start the previous release and wait for
`/health`. If verification fails, the app stays stopped: follow
[backup-and-restore.md](backup-and-restore.md).

Every change made after the upgrade started is lost. That is why the app is stopped
for the pre-upgrade backup and the upgrade. Migrations stay forward-only: a rollback
restores data. It never runs a "down" migration.

## Test-only option

`--unsigned-test-image` (for `install` and `upgrade`) skips the signature check for a
locally built image. It is refused unless `TAXDESK_ALLOW_UNSIGNED_TEST_IMAGES=1` is set,
and it prints a warning. It exists only for local demonstrations and tests
([evidence](../product/evidence/td-010-012-operator-cli.md)). Never set that variable
on a firm's server or on vendor staging: the production path always verifies.

## Environment variables of the CLI

Operators set none of these. Tests and local demonstrations use them.

| Variable | Default | Purpose |
| --- | --- | --- |
| `TAXDESK_HOME` | `/opt/taxdesk` | Bundle, env file and `state/`. Any other value also lifts the root requirement. |
| `TAXDESK_PROJECT` | `taxdesk` | Compose project name. |
| `TAXDESK_COMPOSE_OVERRIDE` | none | Extra Compose file (local tests only). |
| `TAXDESK_COSIGN` | `cosign` | The cosign binary. |
| `TAXDESK_HEALTH_TIMEOUT` | `180` | Seconds to wait for `/health`. |
