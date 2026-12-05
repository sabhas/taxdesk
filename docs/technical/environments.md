---
title: Environments and deployment
status: accepted
version: 2.0
owners: [engineering, operations]
last_reviewed: 2026-12-05
related:
  - architecture.md
  - migrations.md
  - ci.md
  - ../guides/release.md
  - ../guides/install-and-upgrade.md
  - ../adr/0018-self-hosted-distributable-deployment.md
  - ../adr/0019-per-install-backups.md
  - ../product/prd/epic-00-foundation-and-platform.md
---

# Environments and deployment

TaxDesk is self-hosted: every firm runs its own install, one Docker Compose
project on its own server ([ADR 0018](../adr/0018-self-hosted-distributable-deployment.md)).
CI builds and signs release images; it never deploys. An operator installs and
upgrades each server with the `taxdesk` host CLI. Nothing is shared between
installs: each has its own database, keys, backup bucket, Turnstile widget and
Microsoft app registration redirect URI.

## Environment matrix

| Concern | development | vendor staging | production (one per firm) |
| --- | --- | --- | --- |
| Purpose | Contributor workstation, synthetic data only | Proving each release candidate, synthetic data only | Live firm data |
| Where | Developer machine | Vendor's own server, hostname on the vendor's domain | The firm's server |
| How it runs | `pnpm dev:api` + `pnpm dev:web` | Install stack (`taxdesk install`) | Install stack (`taxdesk install`) |
| PostgreSQL | `docker-compose.dev.yml` (PostgreSQL 17) or a development database | The install's own `postgres:17` container | The install's own `postgres:17` container |
| Settings | root `.env` / `.env.local` (git-ignored) | `/opt/taxdesk/taxdesk.env` (root, `chmod 600`) | `/opt/taxdesk/taxdesk.env` (root, `chmod 600`) |
| Image | none (source) | each `vX.Y.Z-rc.N`, then the final `vX.Y.Z` | final `vX.Y.Z` releases only |
| `ENVIRONMENT` | `development` | `staging` | `production` |

`ENVIRONMENT` and `RELEASE_VERSION` are public deployment metadata. The image sets
`RELEASE_VERSION` to its version; they are the only configuration the health
endpoint reads.

## Isolation rules

- Every install generates its own keys and has its own database, env file,
  backup bucket and credentials, image pull token, Turnstile widget and OneDrive
  redirect URI. Never copy an env file from one install to another.
- Only development and vendor staging may contain data, and only synthetic data.
  Real client data appears only in a firm's production install.
- No workflow holds a server credential or connects to an install;
  `pnpm ci:workflows` enforces it. Pull-request builds never read secrets. See
  [ci.md](ci.md).
- PostgreSQL in an install is reachable only on the Compose internal network;
  administrators reach it through an SSH session on the server.

## Local development

`pnpm dev:api` runs the API as an ordinary Node.js process (`tsx watch`, port 8787;
ADR 0018). The same server runs installs: it serves `/api/*`, `/health`, the built web
app and the staff help from one origin, and runs the daily sales tax job in process.
Locally the Vite dev server serves the web app and proxies `/api` and `/health` to it.

Start PostgreSQL 17 with `docker compose -f docker-compose.dev.yml up -d` (database
`taxdesk_development`, role and password `taxdesk`, bound to `127.0.0.1:5432`), or use
any local PostgreSQL 17. The server reads, later files winning and the shell beating all
three: the root `.env`, the root `.env.local`, and `packages/api/.dev.vars`. Unset
values default to the local setup (`ENVIRONMENT=development`,
`DATABASE_URL=postgres://taxdesk:taxdesk@localhost:5432/taxdesk_development`,
`DATABASE_TLS=disable`, `PORT=8787`, `APP_ORIGIN` and `APP_PUBLIC_URL` of
`http://localhost:5173`). Copy `.env.example` to `.env` to override them. Never commit a
real connection string.

The server validates its environment at startup and exits with a message naming each
invalid variable (never its value). Server variables:

| Variable | Meaning |
| --- | --- |
| `ENVIRONMENT`, `RELEASE_VERSION` | Required; reported by `/health` and `/api/v1/app-info`. |
| `DATABASE_URL` | Required `postgres://` URL; one shared pool for the process. |
| `DATABASE_TLS` | `require` (default) or `disable` (database on a private network only). |
| `DATABASE_POOL_MAX` | Pool size, default 10. |
| `HOST`, `PORT` | Listen address, default `127.0.0.1:8787`. |
| `WEB_DIST_DIR` | The built web app (`packages/web/dist`); required outside development. |
| `CLIENT_IP_HEADER` | The one header the trusted proxy sets to the caller's address, for login throttling. When unset the socket address is used. `X-Forwarded-For` and every other forwarded-address header are ignored. |
| `SHUTDOWN_TIMEOUT_MS` | How long `SIGTERM` waits for in-flight requests, default 25000. |

The other API variables (keys, Turnstile, OneDrive, `APP_PUBLIC_URL`, `APP_ORIGIN`) are
unchanged. When `APP_PUBLIC_URL` is HTTPS, the server treats requests behind the
TLS-terminating proxy as HTTPS for the origin check and HSTS. On `SIGTERM` or `SIGINT`
the server stops accepting connections, finishes in-flight requests, stops the
scheduler, and closes the pool. `pnpm --filter @taxdesk/api run build` writes
`packages/api/dist/server.js`, run with `node dist/server.js`.

The server writes one structured JSON line per request to standard output
(`http.request`: method, path without the query string, status, duration, and request
ID) and logs startup, shutdown, and job failures the same way. It never logs bodies,
cookies, or query strings.

The health endpoint does not touch the database, so the server starts even if no
database is running; a database-backed request fails until one is.

Create the development database and apply the forward-only migrations before
database-backed requests work:

```bash
createdb taxdesk_development                       # or provision the managed development database
pnpm db:migrate                                    # uses DATABASE_URL / .env
pnpm db:migrate:status
```

See [`migrations.md`](migrations.md) for clean-database setup, checksum
verification, add-a-migration steps, and the rollback policy.

## Install stack (self-hosted, TD-009)

ADR 0018 runs TaxDesk as one Docker Compose project per firm, on the firm's own server.
Operators install and upgrade it with the `taxdesk` host CLI; see
[`../guides/install-and-upgrade.md`](../guides/install-and-upgrade.md).

### Image

`Dockerfile` at the repository root builds one multi-stage image. The build stage runs
`pnpm install --frozen-lockfile` and bundles every entry point with esbuild; the runtime
stage is `node:22-bookworm-slim` plus the PGDG `postgresql-client-17` (`pg_dump`,
`pg_restore`, `psql`), has no `node_modules`, and runs as the non-root `node` user
(UID 1000). Only `docs/training/` of the documentation enters the build context (the web
build turns it into `/help/`); `.dockerignore` keeps `.env*`, `.dev.vars`, `.git` and
build output out.

```bash
docker build --build-arg VERSION=1.2.3 -t taxdesk:1.2.3 .
```

| Path in the image | Purpose |
| --- | --- |
| `/app/api/server.js` | The Node server (`CMD`), listening on `0.0.0.0:8787`. |
| `/app/web/` | Built web app and staff help (`WEB_DIST_DIR`). |
| `/app/database/migrate.js` | `node /app/database/migrate.js up\|status\|verify`; reads the SQL and manifest from `/app/database/migrations` (`TAXDESK_MIGRATIONS_DIR`). |
| `/app/api/cli/bootstrap.js`, `recover.js` | `auth:bootstrap` and `auth:recover`. |
| `/app/platform/ops-cli.js` | Backup, restore and recovery operations (Epic 7). |
| `/app/platform/taxdesk.js` | In-image installer CLI (`version` today; TD-010 to TD-012 add commands). |

`VERSION` sets the `org.opencontainers.image.version` label and `RELEASE_VERSION`, which
`/health` reports. The image `HEALTHCHECK` calls `/health` every 30 seconds.

### Compose project

`deploy/` is the install bundle, unpacked to `/opt/taxdesk` on the server:

| File | Purpose |
| --- | --- |
| `deploy/compose.yml` | Services `app`, `postgres`, `caddy`, `backup`, and the one-off tools `migrate` and `restore` (profile `tools`). |
| `deploy/database-roles.sql` | The `taxdesk_app` and `taxdesk_backup` database roles and their privileges (TD-015). |
| `deploy/caddy/Caddyfile` | The TLS edge; imports `edge/<EDGE_MODE>-global.caddy` and `edge/<EDGE_MODE>-site.caddy`. |
| `deploy/caddy/cloudflare-ips.caddy` | Cloudflare's published IPv4 and IPv6 ranges, used in `cloudflare` mode. |
| `deploy/taxdesk.env.example` | Every install setting, with placeholders only. |

The install's settings live in `/opt/taxdesk/taxdesk.env` (root-owned, `chmod 600`).
No container loads that file (TD-015). Compose reads it through `--env-file` and passes
each container only the settings it uses, by name
([which container gets what](#which-container-receives-each-setting)). The `taxdesk`
command does all of this; by hand it is:

```bash
cd /opt/taxdesk
docker compose --env-file /opt/taxdesk/taxdesk.env -f compose.yml up -d postgres
docker compose --env-file /opt/taxdesk/taxdesk.env -f compose.yml run --rm migrate node /app/database/migrate.js up
# then apply database-roles.sql as taxdesk does (apply_database_roles in deploy/taxdesk)
docker compose --env-file /opt/taxdesk/taxdesk.env -f compose.yml up -d
```

- **`app`** receives only the API's settings: the four app encryption keys, Turnstile,
  OneDrive, the upload limit, `APP_ORIGIN` and `DATABASE_POOL_MAX`. Compose sets
  `DATABASE_URL` for the `taxdesk_app` role (built from `APP_DATABASE_PASSWORD`),
  `DATABASE_TLS=disable`, `APP_PUBLIC_URL=https://<TAXDESK_DOMAIN>` and
  `CLIENT_IP_HEADER=X-TaxDesk-Client-IP`. It never receives the backup target, SMTP,
  webhook, registry or owner credentials, or `BACKUP_ENCRYPTION_KEY`. It runs with a
  read-only root file system, no Linux capabilities and `no-new-privileges`.
- **`postgres`** is `postgres:17` on the `backend` network, which is `internal` (no route
  out) and publishes no port. Data is in the `postgres-data` volume. It receives only
  `POSTGRES_PASSWORD` from the env file. Administrators use an SSH session and
  `docker compose exec postgres psql -U taxdesk`.
- **`caddy`** publishes 80 and 443 (TCP and UDP) and receives only `TAXDESK_DOMAIN`,
  `EDGE_MODE` and `ACME_EMAIL`. Certificates are kept in the `caddy-data` volume.
- **`backup`** uses the same image and runs the scheduled export and health alerts
  (TD-012). It receives the backup target, alert and SMTP settings,
  `BACKUP_ENCRYPTION_KEY`, `TAXDESK_DOMAIN` and the thresholds, and signs in as
  `taxdesk_backup` (built from `BACKUP_DATABASE_PASSWORD`). It never receives the app's
  encryption keys or the Turnstile and OneDrive secrets.
- **`migrate`** and **`restore`** are one-off tools in the `tools` profile: `up` never
  starts them, and `taxdesk` runs them with `docker compose run`. They are the only
  containers that sign in as the owner, `taxdesk`. `migrate` runs the migrations,
  `auth:bootstrap` and `auth:recover`, and receives nothing but its `DATABASE_URL`.
  `restore` drops, recreates and restores the database for `taxdesk restore` and
  `rollback`, with the backup service's settings and state volume.

### Database roles (TD-015)

| Role | Used by | Can |
| --- | --- | --- |
| `taxdesk` | `migrate`, `restore`, `taxdesk` through `psql` in the `postgres` container | Everything: `POSTGRES_USER` of the `postgres:17` image, a superuser that owns the database and every object in it. |
| `taxdesk_app` | `app` | `SELECT`, `INSERT`, `UPDATE`, `DELETE` on the application tables and `USAGE`, `SELECT` on sequences. Not a superuser; cannot create databases, roles or tables; owns nothing; no `TRUNCATE`, `TRIGGER` or `REFERENCES`; no access to `taxdesk_migration_ledger`. |
| `taxdesk_backup` | `backup` | A member of `pg_read_all_data` and nothing else: reads every table for `pg_dump`, the recovery snapshot and `doctor`, writes none. |

[`deploy/database-roles.sql`](../../deploy/database-roles.sql) creates the two login
roles, sets their passwords and grants exactly those privileges, and removes any
privilege or membership added by hand. Default privileges give tables a later migration
creates the same row privileges. Because `taxdesk_app` owns no table, it cannot drop or
disable a trigger, so the append-only and immutability triggers hold. It cannot set
`session_replication_role` either. `taxdesk` applies the file through the `postgres`
container as the owner after every migration run (`install`, `upgrade`) and after every
restore (`restore`, `rollback`), because `pg_restore --no-privileges` leaves a restored
database without grants. It does not use the TaxDesk image, so a rollback to an older
release is covered too. The role passwords travel on `psql`'s standard input, never on a
command line. The file is idempotent and runs in one transaction.
`pnpm test:migrations` runs it against PostgreSQL
(`packages/database/src/roles.integration.test.ts`), and `pnpm test:api-db` runs every
API PostgreSQL suite as an application role created by it.

### Edge modes and the client address

| `EDGE_MODE` | TLS | Client address |
| --- | --- | --- |
| `direct` (default) | Caddy obtains a Let's Encrypt certificate for `TAXDESK_DOMAIN`. | The TCP peer. No proxy is trusted, so `X-Forwarded-For` and similar headers are ignored. |
| `cloudflare` | The zone is proxied with SSL/TLS "Full (strict)"; Caddy still holds a Let's Encrypt certificate (HTTP-01 through the proxy). | `CF-Connecting-IP`, but only when the peer is in `cloudflare-ips.caddy` (`trusted_proxies` with `trusted_proxies_strict`). Caddy drops connections from public addresses outside those ranges. |

In both modes Caddy sends the address to the app in exactly one header,
`X-TaxDesk-Client-IP`, overwriting any value the client sent, and removes
`CF-Connecting-IP`, `X-Real-IP` and `True-Client-IP`. The app reads only that header
(`CLIENT_IP_HEADER`). The client address is correct only when Docker preserves the source
address of published ports, as it does on a Linux host with its default iptables rules.
Behind Docker Desktop every request appears to come from the Docker gateway. Update
`cloudflare-ips.caddy` from <https://www.cloudflare.com/ips-v4> and `ips-v6` in a release.
Evidence for the stack: [`td-009-install-stack.md`](../product/evidence/td-009-install-stack.md).

## Install settings

Every setting lives in the install's env file, written by `taxdesk install` from
[`deploy/taxdesk.env.example`](../../deploy/taxdesk.env.example). Settings are never
committed and never returned by an API. A missing value fails closed with `503` at the
point of use instead of disabling the control. `pnpm ci:config-posture` fails CI when
`compose.yml` uses a variable the example does not document, or the example holds a
real-looking secret.

| Name | Kind | Purpose |
| --- | --- | --- |
| `TAXDESK_IMAGE` | setting | The pinned image, `ghcr.io/<owner>/taxdesk:<version>`. `taxdesk upgrade` changes it. Never `latest`. |
| `TAXDESK_RELEASE_REPO` | setting | `<owner>/taxdesk`; the repository whose `release.yml` signature `taxdesk upgrade` verifies. |
| `TAXDESK_DOMAIN`, `EDGE_MODE`, `ACME_EMAIL` | setting | Hostname, `direct` or `cloudflare`, and the Let's Encrypt contact. |
| `POSTGRES_PASSWORD` | secret | Password of the install's `taxdesk` database role, which owns the database (generated). Only the `migrate` and `restore` tools and `postgres` receive it. |
| `APP_DATABASE_PASSWORD` | secret | Password of the `taxdesk_app` role the app signs in as (generated; TD-015). |
| `BACKUP_DATABASE_PASSWORD` | secret | Password of the `taxdesk_backup` role the backup service signs in as (generated; TD-015). |
| `MFA_ENCRYPTION_KEY` | secret | base64url 32-byte AES-256-GCM key that encrypts TOTP secrets (generated). Losing it forces every user through `disable-mfa` recovery. |
| `CLIENT_DATA_ENCRYPTION_KEY` | secret | base64url 32-byte AES-256-GCM key that encrypts client CNIC/NTN values ([ADR 0004](../adr/0004-client-identifier-protection-and-visibility.md)). Without it, client creation and identifier edits return `503`. |
| `CLIENT_IDENTIFIER_INDEX_KEY` | secret | A different base64url 32-byte key for the CNIC/NTN HMAC blind index. Never rotate it without re-indexing every client. |
| `STORAGE_TOKEN_ENCRYPTION_KEY` | secret | base64url 32-byte key that encrypts document storage tokens and upload-session handles ([ADR 0006](../adr/0006-provider-neutral-document-storage.md)). Losing it only requires an administrator to reconnect storage. |
| `BACKUP_ENCRYPTION_KEY` | secret | base64url 32-byte key for export archives. Keep an offline copy: without it no export can be restored. |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | setting, secret | The install's own Cloudflare Turnstile widget for the install's hostname, required once a login is throttled. |
| `ONEDRIVE_CLIENT_ID` | setting | Application (client) ID of the Microsoft app registration (Personal accounts). Register the redirect URI `https://<TAXDESK_DOMAIN>/settings/storage/callback`. Without it, the storage page reports "not configured". |
| `ONEDRIVE_CLIENT_SECRET` | secret | Optional; only for a confidential web app registration. A public client relies on PKCE alone. |
| `ONEDRIVE_AUTHORITY` | setting | Optional Microsoft identity tenant segment; defaults to `consumers`. |
| `DOCUMENT_MAX_UPLOAD_BYTES` | setting | Optional upload limit in bytes; defaults to 262144000 (250 MiB). |
| `APP_ORIGIN` | setting | Optional comma-separated extra origins accepted by the mutation Origin check. |
| `DATABASE_POOL_MAX` | setting | Optional pool size, default 10. |
| `TAXDESK_IMAGE_REPOSITORY` | setting | `ghcr.io/<owner>/taxdesk`; `taxdesk upgrade <version>` pins `TAXDESK_IMAGE` to the verified digest in this repository. |
| `TAXDESK_REGISTRY_USERNAME`, `TAXDESK_REGISTRY_TOKEN` | setting, secret | The install's own read-only, revocable image pull account and token. |
| `BACKUP_S3_*` | setting, secret | The install's S3-compatible backup target: endpoint, region, bucket, and an upload-only access key and secret. The credential must not be able to delete or overwrite. |
| `BACKUP_TIME`, `BACKUP_RETENTION_DAYS` | setting | Daily export time in the firm timezone (default 02:00) and the retention recorded in the manifest (at least 35 days, enforced by the bucket). |
| `ALERT_CHANNEL`, `ALERT_EMAIL_TO`, `ALERT_WEBHOOK_URL` | setting, secret | Where install alerts go: `email`, `webhook`, or both. A webhook URL is a secret. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM` | setting, secret | SMTP relay for email alerts (STARTTLS or implicit TLS, AUTH PLAIN). |
| `BACKUP_MAX_AGE_HOURS`, `ALERT_DISK_MIN_FREE_PERCENT`, `ALERT_CERT_MIN_DAYS` | setting | Alert thresholds for a stale export, low disk space, and certificate expiry; `taxdesk doctor` uses the same values. |
| `TAXDESK_TLS_CHECK_ADDRESS` | setting | Optional address the certificate check connects to instead of the public hostname. |

Compose sets `DATABASE_URL` (a different role for the app, the backup service and the
tools), `DATABASE_TLS`, `HOST`, `PORT`, `APP_PUBLIC_URL` (`https://<TAXDESK_DOMAIN>`) and
`CLIENT_IP_HEADER`. The `backup` service keeps the
latest local manifest, alert state and the upgrade record in the `taxdesk-state`
volume. The backup target and alert channel are described in
[`../guides/backup-and-restore.md`](../guides/backup-and-restore.md). Generate a key by
hand, if ever needed, with `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`.

### Which container receives each setting

The settings table in
[`packages/platform/src/install/settings.ts`](../../packages/platform/src/install/settings.ts)
records, for every setting, the containers that receive it (`receivedBy`).
`deploy/compose.yml` follows it, `pnpm ci:config-posture` fails when it does not
(`SERVICE_SECRETS_SCOPED`, `SERVICE_DATABASE_ROLES`), and `taxdesk doctor` checks the
running app (`APP_SECRETS`, `APP_DATABASE_ROLE`).

| Container | Receives |
| --- | --- |
| `app` | `ENVIRONMENT`, `APP_DATABASE_PASSWORD` (in its `DATABASE_URL`), `MFA_ENCRYPTION_KEY`, `CLIENT_DATA_ENCRYPTION_KEY`, `CLIENT_IDENTIFIER_INDEX_KEY`, `STORAGE_TOKEN_ENCRYPTION_KEY`, `TURNSTILE_*`, `ONEDRIVE_*`, `DOCUMENT_MAX_UPLOAD_BYTES`, `APP_ORIGIN`, `DATABASE_POOL_MAX` |
| `backup` | `ENVIRONMENT`, `TAXDESK_DOMAIN`, `BACKUP_DATABASE_PASSWORD` (in its `DATABASE_URL`), `BACKUP_ENCRYPTION_KEY`, `BACKUP_S3_*`, `BACKUP_TIME`, `BACKUP_RETENTION_DAYS`, `ALERT_*`, `SMTP_*`, `BACKUP_MAX_AGE_HOURS`, `TAXDESK_TLS_CHECK_ADDRESS` |
| `restore` (tool) | What `backup` receives, but signed in as the owner (`POSTGRES_PASSWORD`) |
| `migrate` (tool) | Only the owner's `DATABASE_URL` |
| `caddy` | `TAXDESK_DOMAIN`, `EDGE_MODE`, `ACME_EMAIL` |
| `postgres` | `POSTGRES_PASSWORD` |
| none (the `taxdesk` command and Compose only) | `TAXDESK_IMAGE`, `TAXDESK_IMAGE_REPOSITORY`, `TAXDESK_RELEASE_REPO`, `TAXDESK_REGISTRY_USERNAME`, `TAXDESK_REGISTRY_TOKEN` |

An install made before TD-015 has no `APP_DATABASE_PASSWORD` or
`BACKUP_DATABASE_PASSWORD`. `taxdesk upgrade` adds both (generated, 64 hexadecimal
characters) once the new release's signature verifies, without changing any other
value, and applies the roles before it stops the app. Until then, `doctor` and the other
commands ask for the upgrade. Copy the env file to the offline key store again
afterwards.

The first administrator is created by `taxdesk install` (which runs
`auth:bootstrap`), and lockouts are recovered with `auth:recover`. See
[`../guides/administrator-recovery.md`](../guides/administrator-recovery.md).

The OneDrive grant is delegated `Files.ReadWrite.AppFolder` + `offline_access`, so
TaxDesk can only see its own app folder. Connect it from **Settings → Storage** as
an administrator after the values above are set.

The TD-005 OneDrive feasibility spike adds **no** install setting. It runs on an
operator workstation as a local CLI, is a public client using PKCE (so it has no
client secret), and holds tokens in memory only. Its configuration comes from CLI
flags and these local, non-secret variables:

| Variable | Purpose |
| --- | --- |
| `TAXDESK_MS_GRAPH_CLIENT_ID` | Application (client) ID of the non-production spike registration |
| `TAXDESK_SPIKE_OPERATOR` | Name recorded in the committed evidence file |

See [`../guides/onedrive-spike.md`](../guides/onedrive-spike.md). Do not put a Graph
client secret, refresh token, or access token in `.env` or an install's env file for
the spike.

## Releases and upgrades

CI publishes releases; operators deploy them:

1. A `vX.Y.Z-rc.N` tag publishes a signed candidate image and bundle
   ([`ci.md`](ci.md#release-workflow)).
2. The vendor upgrades vendor staging with `taxdesk upgrade X.Y.Z-rc.N`, then
   runs `pnpm ci:staging-smoke --url https://<vendor-staging-host> --release X.Y.Z-rc.N`.
3. When the candidate passes, the vendor tags `vX.Y.Z` from the same commit.
4. Each firm's operator runs `taxdesk upgrade X.Y.Z`, which verifies the image
   signature, takes an encrypted backup, runs the migrations as a one-off
   container and waits for `/health`; `taxdesk rollback` undoes it.

The full procedure, including per-install pull tokens, is in
[`../guides/release.md`](../guides/release.md); installing and upgrading a server
is in [`../guides/install-and-upgrade.md`](../guides/install-and-upgrade.md), and
onboarding a new firm in
[`../guides/new-firm-onboarding.md`](../guides/new-firm-onboarding.md). Record every
install in the [fleet inventory](../guides/fleet-inventory-template.md).

### Scheduled job

The Node.js server runs the monthly sales tax job (Epic 10) from an in-process timer
every day at 00:05 `Asia/Karachi`. Each run opens any missing monthly sales tax return
case for the current period and records itself in `sales_tax_job_runs`; a day missed
while the process was down is repaired by the next run. Locally it runs while
`pnpm dev:api` is running. To run it now, press **Run now** on Firm settings.

Check runs on the Firm settings page (Monthly sales tax returns) or in the
`sales_tax_job_run` audit events. The page warns when no run has succeeded for 48
hours; an administrator can press **Run now** to recover.

### Web application and staff help

The same Node.js process serves the built web app from `WEB_DIST_DIR`: static assets,
and the app shell for every client-side route. `/api/*` and `/health` are never answered
by the web routes, so an unknown API path stays a JSON 404. The browser never connects
to PostgreSQL or a storage provider directly. The app sends every security header
(content security policy, `X-Frame-Options`, `X-Content-Type-Options`, referrer,
permissions and opener policies, and HSTS over HTTPS) from Hono middleware
(`packages/api/src/middleware/security.ts`), which is their single source of truth.

`/help/` is the staff help bundle (TD-806). The web build generates it into
`dist/help/` from `docs/training/` (`packages/web/build/help-site.ts`). Only the
staff guides, the glossary, and the staff part of troubleshooting are included.
For every `/help` request, the server checks the request's cookie with
`GET /api/v1/auth/session`:

| Session check result | Help response |
| --- | --- |
| `200` | The page, with `Cache-Control: private, no-cache`, `Vary: Cookie`, and the web security headers |
| `401` or `403` | `303` to `/?returnTo=<help path>`. The app returns the user to that page after sign-in |
| Any other status or an unreachable API | `503`. The page is never served without a confirmed session |

Verify a running install from outside with `pnpm ci:staging-smoke`
([`ci.md`](ci.md#install-smoke-check)).

## Health contract

`GET /health` returns `200` with exactly three fields and a `Cache-Control:
no-store` header:

```json
{
  "environment": "staging",
  "releaseVersion": "1.2.3",
  "requestId": "0f2c…"
}
```

`X-Request-Id` keeps a bounded, header-safe inbound value or generates a UUID,
and always matches the `requestId` in the body.

## Problem Details and request IDs

API failures use the shared `ProblemDetailsSchema` from `@taxdesk/shared` and
return `Content-Type: application/problem+json`. The body contains `type`,
`title`, `status`, `code`, `detail`, `requestId`, and optional field `errors`.
The contract is strict, so database names, infrastructure addresses, provider
tokens, and raw exception messages cannot be added accidentally. Unhandled
errors are logged as structured JSON containing only the event name, request ID,
and error class; raw errors and secrets are never serialized.

### Verify on vendor staging and a firm's install

```bash
# 1. The payload contains the expected environment and version.
curl -fsS https://<install-host>/health | jq -e \
  '.environment == "staging" and (.releaseVersion | length > 0) and (.requestId | length > 0)'

# 2. The payload exposes the three allowed keys and nothing else.
curl -fsS https://<install-host>/health | jq -e \
  '(keys | sort) == ["environment","releaseVersion","requestId"]'

# 3. No secrets, database names, connection details, or infrastructure hosts.
curl -fsS https://<install-host>/health | grep -Eiv \
  'password|secret|postgres|taxdesk_(development|staging|production)|internal|\.example|\.internal'
```

The same assertions run in the automated suite:
`packages/api/src/index.test.ts` asserts the exact key set and that a payload
built from configuration containing a database URL and a client secret never
appears in the response, while
`packages/shared/src/health.test.ts` rejects unknown fields.

## Recovery and backup posture

Each install backs itself up ([ADR 0019](../adr/0019-per-install-backups.md)): the
`backup` service writes a daily encrypted export to the firm's own S3-compatible
bucket, whose credential can upload but not delete or overwrite, with retention or
object lock of at least 35 days. A failed or stale export, low disk space and an
expiring certificate alert the install's configured channel and appear in
`taxdesk doctor`. Restores follow
[`../guides/backup-and-restore.md`](../guides/backup-and-restore.md) and are verified
with `restore-verify`. `taxdesk upgrade` takes an encrypted backup before every upgrade
and stops if it fails.

Real client data remains forbidden on vendor staging.
