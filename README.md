# TaxDesk

TaxDesk is a single-firm tax practice workspace. This repository is a pnpm
workspace modular monolith containing the React/Vite web app, Hono API (one
Node.js server),
shared Zod contracts, database package, and test utilities.

New to TaxDesk? Open the training guide at
[`docs/training/index.html`](docs/training/index.html) in a browser (no build or
server needed). It covers local, staging, and production setup, day-to-day use for
each role, and a UAT scenario catalogue for every story.

Firm staff get a staff-only part of that guide inside the app. `pnpm build` (the
web build) publishes it at `/help/`, and the Node server serves it only to
signed-in users. `pnpm dev:web` serves it at `/help/` without the sign-in check.

## Requirements

- Node.js 22+
- pnpm 10+

## Commands

| Task                                                 | Command             |
| ---------------------------------------------------- | ------------------- |
| Install dependencies                                 | `pnpm install`      |
| Type check every package                             | `pnpm typecheck`    |
| Lint every package (includes import-boundary checks) | `pnpm lint`         |
| Check formatting                                     | `pnpm format:check` |
| Apply formatting                                     | `pnpm format`       |
| Run all tests                                        | `pnpm test`         |
| Build every package                                  | `pnpm build`        |
| Run the full quality gate                            | `pnpm verify`       |

`pnpm verify` runs type check, lint, format check, tests, migration checksum
validation, secret scanning, workflow-policy enforcement, the install config
check, the gate self-test, and build in order. CI runs the same gates after
`pnpm install --frozen-lockfile`.

## Dependency reset

The optional [`just`](https://github.com/casey/just) recipes wrap the safe
reinstall paths. Install it with `brew install just`, then run `just` from the
repo root to list recipes.

| Task                                                           | Command                |
| -------------------------------------------------------------- | ---------------------- |
| Install from the committed lockfile                            | `just install`         |
| Remove `node_modules` and reinstall                            | `just reinstall`       |
| Reinstall including optional native packages for all platforms | `just reinstall-force` |
| Intentionally regenerate `pnpm-lock.yaml`                      | `just relock`          |
| Run the complete quality gate                                  | `just verify`          |
| Show platform and installed Rollup binaries                    | `just doctor`          |

`pnpm-lock.yaml` is versioned and should not be deleted for routine
troubleshooting. `just reinstall` removes only generated `node_modules`
directories; `just relock` is for deliberate dependency changes and its result
must be reviewed and committed. Without `just`, run the equivalent commands
directly:

```bash
rm -rf node_modules packages/*/node_modules
pnpm install --frozen-lockfile
```

Use `pnpm install --frozen-lockfile --force` only when a shared workspace's
native optional dependency is missing because `node_modules` was last populated
on a different operating system or CPU architecture.

## Workspace layout

```text
packages/
  api/         Hono API and its Node.js server (domain services, routes,
               request-ID middleware, web and help serving, daily job timer)
  database/    Drizzle/PostgreSQL client, forward-only migration runner, and
               migrations/ SQL files
  onedrive-spike/  TD-005 throwaway feasibility harness and its report CLI
               (not deployed and not imported by the product)
  platform/    CI gates (workflow policy, install config, secrets, release
               tags), install smoke check, backup and recovery operations
  shared/      Shared Zod contracts and public DTOs
  test-utils/  Shared test helpers
  web/         React/Vite web application and the staff help build
deploy/        Install bundle: compose.yml, Caddy edge config, env file example
Dockerfile     The TaxDesk image (API, web app, migrations, operator CLIs)
CHANGELOG.md   Release notes; each release's section becomes its GitHub Release
```

The web UI uses shadcn/ui components on Base UI with Tailwind CSS and shared
design tokens. See `docs/technical/design-system.md` before adding UI.

## Environments

TaxDesk is self-hosted: each firm runs its own install (one Docker Compose
project on its own server), and the vendor runs one more as vendor staging. CI
builds and signs releases but never deploys; an operator upgrades each install
with `taxdesk upgrade`. See
[`docs/technical/environments.md`](docs/technical/environments.md) for the
environment matrix and install settings, and
[`docs/guides/release.md`](docs/guides/release.md) for cutting a release.

| Task                                     | Command                                          |
| ---------------------------------------- | ------------------------------------------------ |
| Start local PostgreSQL 17 (Docker)       | `docker compose -f docker-compose.dev.yml up -d` |
| Run the API locally (Node.js, port 8787) | `pnpm dev:api`                                   |
| Run the web app locally                  | `pnpm dev:web`                                   |

Releases are cut by pushing a version tag: `vX.Y.Z-rc.N` publishes a release
candidate (prerelease) to prove on vendor staging, `vX.Y.Z` the final release.
For a candidate the `Release` workflow builds the image, pushes it to GitHub
Container Registry and signs it with cosign (keyless). A final tag does not
rebuild: it promotes the signed image of the latest candidate tagged on the same
commit and signs it again under the final tag. Both publish a GitHub Release with
the install bundle and the [`CHANGELOG.md`](CHANGELOG.md) section. No workflow
holds a server credential or connects to an install. Pull-request builds run
with read-only permissions and no secrets. See
[`docs/technical/ci.md`](docs/technical/ci.md) for the workflows, the policy
rules and the required branch-protection checks.

| Task                                   | Command                  |
| -------------------------------------- | ------------------------ |
| Scan tracked files for secrets         | `pnpm ci:secrets`        |
| Enforce the CI/release workflow policy | `pnpm ci:workflows`      |
| Check the install bundle configuration | `pnpm ci:config-posture` |
| Prove failing gates are rejected       | `pnpm ci:selftest`       |
| Validate a release tag and its notes   | `pnpm ci:release-tag`    |
| Smoke-test a running install           | `pnpm ci:staging-smoke`  |
| Verify a database's TLS and role       | `pnpm ci:db-posture`     |
| Check an export manifest               | `pnpm ci:backup-verify`  |

### Container image and install stack (ADR 0018)

Each firm's install runs one image under the Compose project in `deploy/` (services
`app`, `postgres` 17, `caddy`, `backup`, and the one-off `migrate` and `restore` tools).
No container loads the env file; each gets only its own settings, and the app and backup
service sign in to PostgreSQL with their own roles (`deploy/database-roles.sql`, TD-015).
See "Install stack" in [`docs/technical/environments.md`](docs/technical/environments.md).

| Task                                     | Command                                                                                                                |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Build the image                          | `docker build --build-arg VERSION=<version> -t taxdesk:<version> .`                                                    |
| Start the stack (from the bundle folder) | `docker compose --env-file /opt/taxdesk/taxdesk.env -f compose.yml up -d`                                              |
| Run the migrations in the image          | `docker compose --env-file /opt/taxdesk/taxdesk.env -f compose.yml run --rm migrate node /app/database/migrate.js up`  |
| Print the image's release version        | `docker compose --env-file /opt/taxdesk/taxdesk.env -f compose.yml run --rm app node /app/platform/taxdesk.js version` |

### Operator CLI (TD-010 to TD-012)

On a server, operators use `taxdesk` (the bash script `deploy/taxdesk`, installed to
`/usr/local/bin` by `infra/provision.sh`). It drives `docker compose`, and its logic
runs inside the image (`node /app/platform/taxdesk.js`). See
[`docs/guides/install-and-upgrade.md`](docs/guides/install-and-upgrade.md),
[`docs/guides/new-firm-onboarding.md`](docs/guides/new-firm-onboarding.md) and
[`docs/guides/backup-and-restore.md`](docs/guides/backup-and-restore.md).

| Task                                             | Command                                                      |
| ------------------------------------------------ | ------------------------------------------------------------ |
| Prepare an Ubuntu 24.04 server (idempotent)      | `sudo ./infra/provision.sh --edge-mode direct --ssh-key "…"` |
| Install TaxDesk for a firm                       | `sudo taxdesk install`                                       |
| Check version, migrations, disk, cert, backup    | `sudo taxdesk doctor`                                        |
| Back up now to the firm's bucket                 | `sudo taxdesk backup`                                        |
| Upgrade (signature check, backup, migrate)       | `sudo taxdesk upgrade <version>`                             |
| Undo the last upgrade (restore and verify)       | `sudo taxdesk rollback`                                      |
| Restore a backup                                 | `sudo taxdesk restore --object <manifest key>`               |
| List backups, test the target, send a test alert | `sudo taxdesk backups`, `check-target`, `alert-test`         |

## Data import, backup, and recovery (Epic 7)

Administrators import existing clients, active cases, and opening balances
from versioned CSV templates in **Data import**; see
[`docs/guides/data-import.md`](docs/guides/data-import.md). Backups and
restores follow [`docs/guides/backup-and-restore.md`](docs/guides/backup-and-restore.md),
and the migration rehearsal follows
[`docs/guides/migration-rehearsal.md`](docs/guides/migration-rehearsal.md).

| Task                                                         | Command                      |
| ------------------------------------------------------------ | ---------------------------- |
| Encrypted `pg_dump` export of `DATABASE_URL` with a manifest | `pnpm ops:backup-export`     |
| Decrypt an export for `pg_restore`                           | `pnpm ops:backup-decrypt`    |
| Record counts, money totals, and integrity of a database     | `pnpm ops:recovery-snapshot` |
| Verify a restored database against the source and the RTO    | `pnpm ops:restore-verify`    |
| Generate synthetic, production-shaped import files           | `pnpm ops:sample-import`     |

Each command prints `--help` usage and one JSON report line; none prints a
connection string, key, or record content.

## OneDrive Personal feasibility spike

TD-005 is a throwaway harness, not a product feature. It proves that the
intended Microsoft Personal account can support the document workflow and
writes a strict, secret-free evidence record. It is not deployed and is not
imported by the API or the web application.

| Task                            | Command                                            |
| ------------------------------- | -------------------------------------------------- |
| Run the OneDrive Personal spike | `pnpm spike:onedrive --client-id <application-id>` |

See [`docs/guides/onedrive-spike.md`](docs/guides/onedrive-spike.md) for the app
registration, the exact delegated scopes, the revocation step, and the evidence
recording. The recorded outcome lives in
[`docs/product/sprint-1-review-notes.md`](docs/product/sprint-1-review-notes.md).

## Database migrations

Migrations are forward-only and checksummed against
[`packages/database/migrations/manifest.json`](packages/database/migrations/manifest.json).
They are applied before the new app version starts. See
[`docs/technical/migrations.md`](docs/technical/migrations.md) for the full
runbook, including clean-database setup and rollback policy.

| Task                                                                        | Command                    |
| --------------------------------------------------------------------------- | -------------------------- |
| Apply pending migrations to `DATABASE_URL`                                  | `pnpm db:migrate`          |
| Show applied/pending migrations (`--check` fails on pending)                | `pnpm db:migrate:status`   |
| Verify files against the committed checksum manifest (no database, CI gate) | `pnpm db:migrate:verify`   |
| Record new migrations in the manifest (never rewrites history)              | `pnpm db:migrate:manifest` |
| Run the PostgreSQL migration and database roles integration suites          | `pnpm test:migrations`     |

The last command requires `TAXDESK_MIGRATIONS_TEST_DATABASE_URL` pointing at a
disposable database whose name ends in `_test`; without it the integration tests
are skipped and `pnpm test` still runs the unit suite.

`pnpm db:migrate` and `pnpm db:migrate:status` read `DATABASE_URL` from the
repo-root `.env` or `.env.local` (both git-ignored). An explicit shell value or a
`--database-url` argument takes precedence, which is how CI and staging pass the
secret. Add the variable to `.env` as shown in `.env.example`. In an install,
the migrations run inside the image (`taxdesk upgrade` does this).

## API and web walking skeleton

The web dev server proxies `/health` and `/api` requests to
`http://localhost:8787`. In an install, the Node server serves the web app, the
API and the staff help from one origin, so the browser always uses same-origin
requests.

The API exposes `GET /health` for environment, release version, and request ID
only, and `GET /api/v1/app-info` as a durable smoke-test endpoint; real product
endpoints are added story by story. The React shell calls `/health`, shows
loading and success states, and presents a friendly retryable error with the
request reference ID when the health call fails.

## Identity and access

Epic 1 adds custom staff accounts (username and password) with mandatory TOTP MFA. There is no public
registration: the first administrator is created offline, and everyone else is
invited by an administrator with a one-time 30-minute link that TaxDesk shows
but never emails.

| Task                                                               | Command               |
| ------------------------------------------------------------------ | --------------------- |
| Create the firm and first administrator (refuses a second run)     | `pnpm auth:bootstrap` |
| Offline lockout recovery (reset password, disable MFA, reactivate) | `pnpm auth:recover`   |
| Run the identity repository integration suite                      | `pnpm test:api-db`    |

Both CLIs need deployment-level `DATABASE_URL` access and write audit events;
see [`docs/guides/administrator-recovery.md`](docs/guides/administrator-recovery.md).
`pnpm test:api-db` needs `TAXDESK_API_TEST_DATABASE_URL` (or
`TAXDESK_MIGRATIONS_TEST_DATABASE_URL`) pointing at a disposable `_test`
database and is skipped otherwise. The suites migrate as that URL's role, which must
be able to create roles, then run the API as the application role `taxdesk_app_it`
(TD-015).

Every `/api/v1` route declares one access policy with `protect()` in
`packages/api/src/middleware/auth.ts` (`public`, `session`, `self_service`,
`permission`, or `self_or_permission`). A route-registry test fails if a route
has no policy and drives every built-in role against every declared
permission. The role/permission catalog lives in `@taxdesk/shared`
(`ROLE_DEFINITIONS`). The decisions are recorded in
[ADR 0001](docs/adr/0001-custom-identity-sessions-and-mfa.md); identity secrets
are listed in [`docs/technical/environments.md`](docs/technical/environments.md).

## API error contract

Every API failure returns RFC 9457-style Problem Details with the
`application/problem+json` content type:

```json
{
  "type": "https://taxdesk.app/problems/not-found",
  "title": "Not Found",
  "status": 404,
  "code": "NOT_FOUND",
  "detail": "The requested resource was not found.",
  "requestId": "0f2c…"
}
```

`ProblemDetailsSchema` and `RequestIdSchema` live in `@taxdesk/shared`;
`errors` is an optional array of `{ field, message }` validation entries. The
API's request-ID middleware keeps a bounded, header-safe inbound `X-Request-Id`
or generates a UUID, echoes it on every response, and never places secrets,
provider tokens, database details, or raw errors in the body or structured log.

## Quality baseline

- Strict TypeScript with `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
  and `verbatimModuleSyntax`.
- ESLint with `typescript-eslint` strict/stylistic rules and `eslint-plugin-boundaries`
  to keep the shared, database, API, web, and test-utils layers separated.
- Prettier formatting for code and configuration files.
- Vitest unit tests in every package, React Testing Library browser-like tests in
  the web package, and an axe accessibility check for the web shell.
