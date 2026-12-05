---
title: Environments and deployment
status: accepted
version: 1.0
owners: [engineering, operations]
last_reviewed: 2026-11-04
related:
  - architecture.md
  - migrations.md
  - ci.md
  - ../product/prd/epic-00-foundation-and-platform.md
---

# Environments and deployment

TaxDesk runs one isolated stack per firm. This runbook covers the
`development`, `staging`, and `production` environments required by TD-002.
Each environment owns a separate managed PostgreSQL database, Hyperdrive
binding, Worker/Pages project, and secret set. Nothing is shared between them.

## Environment matrix

| Concern | development | staging | production |
| --- | --- | --- | --- |
| Purpose | Contributor workstation, synthetic data only | Pre-production verification, synthetic data only | Live firm data |
| Worker name | `taxdesk-api` (local `wrangler dev`) | `taxdesk-api-staging` | `taxdesk-api-production` |
| Worker config | `packages/api/wrangler.toml` (`[vars]`) | `[env.staging]` | `[env.production]` |
| Pages project | local Vite dev server | `taxdesk-web-staging` | `taxdesk-web-production` |
| Managed PostgreSQL | dedicated development database | dedicated staging database | dedicated production database |
| Hyperdrive binding | `HYPERDRIVE` (development ID) | `HYPERDRIVE` (staging ID) | `HYPERDRIVE` (production ID) |
| Secrets | local `.dev.vars` (git-ignored) | `wrangler secret put --env staging` | `wrangler secret put --env production` |
| `ENVIRONMENT` | `development` | `staging` | `production` |

`ENVIRONMENT` and `RELEASE_VERSION` are public deployment metadata and are set
in `[vars]`. They are the only configuration the health endpoint reads.

## Isolation rules

- Databases, Hyperdrive configurations, Worker/Pages projects, and secret sets
  are created separately for each environment. Never point one environment at
  another environment's database or secret.
- Only `development` and `staging` may contain synthetic data. Real client data
  appears in `production` only after the TD-709 restore rehearsal and TD-710
  security review pass.
- Pull-request and preview builds must not have access to production secrets. The workflow policy gate in `pnpm ci:workflows` rejects a `pull_request` workflow that enters an environment or references `secrets.*`; see [ci.md](ci.md).
- Replace every `REPLACE_WITH_*_HYPERDRIVE_ID` placeholder before deploying.

## Managed PostgreSQL and Hyperdrive over TLS

1. Provision a managed PostgreSQL database per environment with automated
   encrypted backups and point-in-time recovery enabled.
2. Create a least-privilege application role per database. It does not own the
   schema and does not have superuser or `CREATEDB`/`CREATEROLE` rights.
3. Create a Hyperdrive configuration per environment:

   ```bash
   pnpm exec wrangler hyperdrive create taxdesk-development \
     --connection-string="postgres://<app-role>:<password>@<host>:5432/<database>?sslmode=require"
   ```

   Repeat with `taxdesk-staging` and `taxdesk-production`. Copy the returned
   Hyperdrive ID into the matching binding in `packages/api/wrangler.toml`.

4. TLS to the managed database is enforced on the Hyperdrive origin
   connection: create and update the configuration with `sslmode=require`, and
   `pnpm ci:db-posture` verifies the live session uses TLS. The Worker's own
   connection to the Hyperdrive binding stays inside Cloudflare's network and
   must **not** request TLS: Hyperdrive does not answer a client TLS handshake,
   so `ssl: 'require'` there hangs every connection until the 30-second connect
   timeout and every database-backed request returns `500`.
   `HYPERDRIVE_EXECUTOR_OPTIONS` in `packages/api/src/dependencies.ts` sets
   this, and a unit test guards it. Direct connections (migrations, CLIs,
   posture checks) still default to `ssl: 'require'` in `createSqlExecutor`
   and `createDatabaseClient`, so a non-TLS direct connection is rejected even
   if the connection string omits a mode. Hyperdrive pools Worker connections
   and exposes only the connection string through the binding; the credential
   never enters source control or logs.

### Local development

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

## Secret sets

Secrets are managed per environment with `wrangler secret put`; they are never
committed and never returned by an API. Database access is supplied by the
Hyperdrive binding. Epic 1 adds the identity values below; every environment
gets its own values, and a missing value fails closed with `503` at the point of
use instead of disabling the control.

| Name | Kind | Purpose |
| --- | --- | --- |
| `MFA_ENCRYPTION_KEY` | Worker secret | base64url 32-byte AES-256-GCM key that encrypts TOTP secrets. Generate with `openssl rand -base64 32 \| tr '+/' '-_' \| tr -d '='`. Losing it forces every user through `disable-mfa` recovery. |
| `CLIENT_DATA_ENCRYPTION_KEY` | Worker secret | base64url 32-byte AES-256-GCM key that encrypts client CNIC/NTN values (Epic 2, [ADR 0004](../adr/0004-client-identifier-protection-and-visibility.md)). Generate like `MFA_ENCRYPTION_KEY`. Without it, client creation and identifier edits return `503`. |
| `CLIENT_IDENTIFIER_INDEX_KEY` | Worker secret | A different base64url 32-byte key for the CNIC/NTN HMAC blind index (duplicate blocking and exact identifier search). Never rotate it without re-indexing every client. |
| `TURNSTILE_SECRET_KEY` | Worker secret | Cloudflare Turnstile Siteverify secret, required once a login is throttled. |
| `TURNSTILE_SITE_KEY` | `[vars]` | Public Turnstile site key returned to the browser with `turnstile_required`. |
| `APP_ORIGIN` | `[vars]` | Optional comma-separated extra origins accepted by the mutation Origin check (the request origin is always allowed). |
| `APP_PUBLIC_URL` | `[vars]` | Optional base URL for one-time activation/reset links; defaults to the request origin. Epic 4 also derives the OneDrive redirect URI from it (`<APP_PUBLIC_URL>/settings/storage/callback`), so storage connection needs it set. |
| `STORAGE_TOKEN_ENCRYPTION_KEY` | Worker secret | base64url 32-byte AES-256-GCM key that encrypts document storage tokens and upload-session handles (Epic 4, [ADR 0006](../adr/0006-provider-neutral-document-storage.md)). Generate like `MFA_ENCRYPTION_KEY`. Without it, storage connection and uploads return `503`; losing it only requires an administrator to reconnect storage. |
| `ONEDRIVE_CLIENT_ID` | `[vars]` | Application (client) ID of the environment's Microsoft app registration (Personal accounts). Each environment uses its own registration whose redirect URI is `<APP_PUBLIC_URL>/settings/storage/callback`. Without it, the storage page reports "not configured". |
| `ONEDRIVE_CLIENT_SECRET` | Worker secret | Optional. Set only when the registration is a confidential web app; a public client relies on PKCE alone. |
| `ONEDRIVE_AUTHORITY` | `[vars]` | Optional Microsoft identity tenant segment; defaults to `consumers` (Personal accounts). |
| `DOCUMENT_MAX_UPLOAD_BYTES` | `[vars]` | Optional upload size limit in bytes; defaults to 262144000 (250 MiB). |

Epic 7 adds no Worker secret. The independent backup export (TD-707) runs in
GitHub Actions in the protected `staging` environment and needs these values
there (later the same names in `production`):

| Name | Kind | Purpose |
| --- | --- | --- |
| `BACKUP_ENCRYPTION_KEY` | Environment secret | base64url 32-byte AES-256-GCM key for export archives. Generate like `MFA_ENCRYPTION_KEY`, and keep a copy in the operator's offline key store: without it no export can be restored. |
| `STAGING_BACKUP_DATABASE_URL` | Environment secret | Connection string `pg_dump` uses (TLS required). A read-only role with `SELECT` on all tables and sequences is enough. |
| `BACKUP_R2_API_TOKEN` | Environment secret | Cloudflare API token limited to object read/write on the backup bucket. |
| `CLOUDFLARE_ACCOUNT_ID` | Environment secret | Already used by deploys. |
| `BACKUP_BUCKET` | Environment variable | R2 bucket name; objects are written under `<environment>/`. Configure a 35-day lifecycle rule. |
| `PG_CLIENT_MAJOR` | Environment variable | Optional PostgreSQL client major version for `pg_dump` (default 17); must be ≥ the server's. |

See [`../guides/backup-and-restore.md`](../guides/backup-and-restore.md).

The first administrator is created with `pnpm auth:bootstrap`, and lockouts are
recovered with `pnpm auth:recover`; both need the environment's `DATABASE_URL`.
See [`../guides/administrator-recovery.md`](../guides/administrator-recovery.md).

The OneDrive grant is delegated `Files.ReadWrite.AppFolder` + `offline_access`, so
TaxDesk can only see its own app folder. Connect it from **Settings → Storage** as
an administrator after the values above are set.

The TD-005 OneDrive feasibility spike deliberately adds **no** Worker secret. It
runs on an operator workstation as a local CLI, is a public client using
PKCE (so it has no client secret), and holds tokens in memory only. Its
configuration comes from CLI flags and these local, non-secret variables:

| Variable | Purpose |
| --- | --- |
| `TAXDESK_MS_GRAPH_CLIENT_ID` | Application (client) ID of the non-production spike registration |
| `TAXDESK_SPIKE_OPERATOR` | Name recorded in the committed evidence file |

See [`../guides/onedrive-spike.md`](../guides/onedrive-spike.md). Do not put a
Graph client secret, refresh token, or access token in `.dev.vars`, `.env`, or a
Worker secret for the spike.

```bash
pnpm exec wrangler secret list --env staging
pnpm exec wrangler secret put <SECRET_NAME> --env staging
```

For local development, copy `packages/api/.dev.vars.example` to
`packages/api/.dev.vars` (git-ignored) and use only non-confidential test
values.

## Deployment

### Automated staging deployment

A successful `CI` run on a `main` push deploys staging automatically through
`.github/workflows/deploy-staging.yml`. The workflow applies migrations, verifies
database and recovery posture, deploys the API Worker and Pages app, then runs a
same-origin smoke check. It runs in the protected `staging` GitHub environment,
never for a pull request, and checks out the exact commit SHA that passed CI.

A manual dispatch must supply a full 40-character commit SHA; a branch name is
rejected. See [`ci.md`](ci.md) for the required environment secrets and
variables, the posture evidence contract, and the rollback procedure.

### API Worker

```bash
# Local development: see "Local development" above (`pnpm dev:api`).

# Staging then production. Apply migrations before each deploy (see
# migrations.md) and confirm the target is current.
DATABASE_URL="postgres://<app-role>:<password>@<host>:5432/<database>?sslmode=require" \
  pnpm db:migrate
DATABASE_URL="postgres://<app-role>:<password>@<host>:5432/<database>?sslmode=require" \
  pnpm db:migrate:status --check

pnpm exec wrangler deploy --config packages/api/wrangler.toml --env staging
pnpm exec wrangler deploy --config packages/api/wrangler.toml --env production
```

Set `RELEASE_VERSION` in the matching `wrangler.toml` environment before a
manual deploy so the health endpoint reports the released build. The automated
staging workflow overrides it with the deployed commit
(`pnpm deploy:api:staging --var RELEASE_VERSION:$DEPLOY_SHA`), so the running
staging health response always identifies the verified commit.

### Scheduled job (cron trigger)

The API Worker also has a `scheduled` handler (Epic 10). `packages/api/wrangler.toml`
declares one cron trigger, `5 19 * * *`, at the top level and in `[env.staging]`
and `[env.production]`. Cron times are UTC, so it runs daily at 00:05
`Asia/Karachi`. Each run opens any missing monthly sales tax return case for the
current period and records itself in `sales_tax_job_runs`; a missed or failed run
is repaired by the next day's run. `wrangler deploy` registers the trigger with the
Worker, so no extra step is needed. The Node.js server (ADR 0018) runs the same job from
an in-process timer at 00:05 `Asia/Karachi`, so locally it runs while `pnpm dev:api` is
running; a day missed while the process was down is repaired by the next run. To run it
now, press **Run now** on Firm settings.

Check runs on the Firm settings page (Monthly sales tax returns) or in the
`sales_tax_job_run` audit events. The page warns when no run has succeeded for 48
hours; an administrator can press **Run now** to recover.

### Web application (Cloudflare Pages)

The Pages Function at `packages/web/functions/[[path]].ts` proxies same-origin
`/health` and `/api/*` requests to the Hono Worker bound as `API`.
`packages/web/public/_routes.json` limits Function invocation to those paths and
`/help`, so static application routes are still served directly by Pages. The
browser never connects to PostgreSQL or a storage provider directly.

`/help/` is the staff help bundle (TD-806). The web build generates it into
`dist/help/` from `docs/training/` (`packages/web/build/help-site.ts`). Only the
staff guides, the glossary, and the staff part of troubleshooting are included.
For every `/help` request, the Function sends the request's cookie to
`GET /api/v1/auth/session`:

| Session check result | Help response |
| --- | --- |
| `200` | The page, with `Cache-Control: private, no-cache`, `Vary: Cookie`, and the same security headers as `public/_headers` |
| `401` or `403` | `303` to `/?returnTo=<help path>`. The app returns the user to that page after sign-in |
| Any other status, an unreachable API, or no binding | `503`. The page is never served without a confirmed session |

Pages does not apply `_headers` to Function responses, so the Function sets the
security headers itself. A unit test fails if its copy differs from `_headers`.

`packages/web/wrangler.toml` declares the service binding per deployment target:

| Pages target | Branch | `API` service binding |
| --- | --- | --- |
| Local/development | local | `taxdesk-api` |
| Staging | `staging` preview | `taxdesk-api-staging` |
| Production | `main` production | `taxdesk-api-production` |

Deploy the two web environments with the repository commands:

```bash
# Build, include functions/, and deploy the staging preview binding.
pnpm deploy:web:staging

# Build, include functions/, and deploy the production binding.
pnpm deploy:web:production
```

The commands run `wrangler` inside `packages/web` (via `pnpm --filter
@taxdesk/web exec`) so Pages resolves the `dist` output, the `functions/`
directory, and the `wrangler.toml` service-binding configuration from that
package rather than relying on a `--cwd` global flag. If a Pages project uses a
different production branch, pass its branch to `wrangler pages deploy`; the
binding must still point at the matching Worker.

Verify the deployed walking skeleton from the Pages host:

```bash
curl -fsS https://<pages-host>/health | jq -e \
  '.environment == "staging" and (.requestId | length > 0)'
curl -fsS https://<pages-host>/api/v1/app-info | jq -e '.name == "TaxDesk API"'
```

Both requests must return the Worker response without a cross-origin browser
request. A missing or misconfigured `API` binding returns a safe `503` Problem
Details response instead of falling through to a static 404.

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

### Verify on staging and production

```bash
# 1. The payload contains the expected environment and version.
curl -fsS https://<api-host>/health | jq -e \
  '.environment == "staging" and (.releaseVersion | length > 0) and (.requestId | length > 0)'

# 2. The payload exposes the three allowed keys and nothing else.
curl -fsS https://<api-host>/health | jq -e \
  '(keys | sort) == ["environment","releaseVersion","requestId"]'

# 3. No secrets, database names, connection details, or infrastructure hosts.
curl -fsS https://<api-host>/health | grep -Eiv \
  'password|secret|postgres|taxdesk_(development|staging|production)|internal|\.example|\.internal'
```

The same assertions run in the automated suite:
`packages/api/src/index.test.ts` asserts the exact key set and that a payload
built from bindings containing a database URL, a Hyperdrive connection string,
and a client secret never appears in the response, while
`packages/shared/src/health.test.ts` rejects unknown fields.

## Recovery and backup posture

Staging must have automated encrypted backups, point-in-time recovery, an
independent encrypted export stored outside the database provider, and an
operator alert on failed recovery checks. `pnpm ci:db-posture` verifies the live
TLS session and least-privilege database role; `pnpm ci:backup-check` validates
the operator-recorded coverage and export evidence. The daily `Platform posture`
workflow re-runs the check and opens an operator issue when it fails. The
evidence contract and runbook live in [`ci.md`](ci.md).

The daily `Independent backup export` workflow (TD-707) writes an encrypted
`pg_dump` archive and manifest to R2, and `Platform posture` also runs
`pnpm ci:backup-verify` against the latest manifest. Restores follow
[`../guides/backup-and-restore.md`](../guides/backup-and-restore.md) and are
verified with `pnpm ops:restore-verify`.

Do not deploy staging while the posture gate fails. Real client data remains
forbidden in staging; the restore rehearsal is TD-708 and the production
readiness decision is TD-710.
