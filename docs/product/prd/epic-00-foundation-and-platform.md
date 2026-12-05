---
title: "Epic 0: Foundation and Platform Validation"
status: in_progress
version: 1.0
owners: [product, engineering]
last_reviewed: 2026-11-04
related:
  - ../roadmap.md
  - ../../technical/architecture.md
  - ../definition-of-done.md
---

# Epic 0: Foundation and Platform Validation

## Scope

Deliver a deployable, observable skeleton and prove that the intended OneDrive Personal account can support the document workflow. This epic creates no real business functionality.

**Out of scope:** client data, authentication UI, production secrets, real customer documents, and a OneDrive adapter used by the product.

## Sprint 1 backlog — 20 points

### TD-001 — Workspace and quality baseline — 3 points

**User story:** As an engineer, I want a consistent workspace and quality commands so that every contributor builds and validates the same application.

- [x] Create pnpm workspace packages for the React web app, API, shared contracts, database, and test utilities.
- [x] Enable strict TypeScript, linting, formatting, and import-boundary checks.
- [x] Provide one documented command for install, type check, lint, test, and build.

### TD-002 — Isolated environments — 3 points

**User story:** As an operator, I want separate local, staging, and production environments so that experiments cannot affect firm data.

- [x] Configure separate managed PostgreSQL databases, Hyperdrive bindings, and secret sets for development, staging, and production.
- [x] Deploy the React application to Cloudflare Pages and the Hono API to Cloudflare Workers; connect to managed PostgreSQL through Hyperdrive over TLS.
- [x] Provide a `/health` response with environment, release version, and request ID only.
- [x] Confirm health responses never reveal secrets, database names, connection details, or infrastructure addresses.

### TD-003 — Migration discipline — 5 points

**User story:** As an engineer, I want repeatable migrations so that database changes are safe and traceable.

- [x] Create a forward-only migration runner and initial migration ledger.
- [x] Support clean managed development-database setup and staging migration application.
- [x] Reject edited historical migrations in CI through checksums.
- [x] Document rollback as a compensating forward migration or controlled database restore.

### TD-004 — API and web walking skeleton — 3 points

**User story:** As an engineer, I want the browser and API deployed together so that later features inherit a working delivery path.

- [x] Serve the React shell from Cloudflare Pages and route same-origin API requests to the staged Hono Worker.
- [x] Define shared Problem Details error schema and request-ID middleware.
- [x] Show a friendly web error state when the API health call fails.

### TD-005 — OneDrive Personal feasibility spike — 4 points

**Verified 2026-10-31.** All six scenarios passed against a real Microsoft
Personal account on the second run; evidence is committed at
[`docs/product/evidence/td-005-onedrive-spike-report.json`](../../evidence/td-005-onedrive-spike-report.json)
and the recorded scopes, callback, expiry behaviour, file-size behaviour, upload
resumption, and reconnect procedure are in
[`docs/product/sprint-1-review-notes.md`](../sprint-1-review-notes.md).

**User story:** As a firm administrator, I want proof that the intended Microsoft account can safely support the planned storage workflow before the application depends on it.

- [x] Register a non-production Microsoft application and delegated OAuth callback.
- [x] Request only documented minimum Graph permissions for OneDrive upload/download.
- [x] Test consent, token refresh, upload, download, upload interruption, and revoked consent using non-confidential test files.
- [x] Record scopes, callback URLs, observed expiry behavior, file-size behavior, and reconnect procedure in the sprint review notes.
- [x] Raise a blocking decision if any required scenario fails.

### TD-006 — Continuous integration and staging deployment — 2 points

**Implemented 2026-11-04.** Pipeline, gates, and runbook are in
[`docs/technical/ci.md`](../../technical/ci.md); the protected workflow files are
`.github/workflows/ci.yml`, `.github/workflows/deploy-staging.yml`, and
`.github/workflows/platform-posture.yml`. The first CI-driven staging run and the
staging-provider posture evidence are recorded in Sprint Review.

**Superseded by ADR 0018/0019.** The self-hosted distribution removed
`deploy-staging.yml`, `backup-export.yml` and `platform-posture.yml` (TD-014),
along with the Hyperdrive posture evidence gate. CI now only checks changes and
publishes signed releases; each install is upgraded by its operator, and
`taxdesk doctor`, the install's alerts and the release workflow cover what those
workflows did. The criteria below are left as they were recorded.

**User story:** As a product owner, I want every change validated before it reaches staging so that defects are found early.

- [x] Run install, type check, lint, tests, migration validation, build, and secret scanning in CI. (`Quality gates`, `Clean database migrations`, and `Secret history scan` jobs; `pnpm ci:secrets`, `pnpm ci:workflows`, `pnpm ci:selftest`.)
- [x] Deploy passing main-branch changes to the isolated staging environment. (`.github/workflows/deploy-staging.yml` runs only after a successful `main` push CI run, or a manual full-SHA dispatch, in the `staging` environment.)
- [ ] Confirm Hyperdrive uses TLS and a least-privilege credential, point-in-time recovery is enabled, independent exports leave the provider, and failed backup checks alert an operator. **Gate implemented and tested** in `pnpm ci:db-posture`, `pnpm ci:backup-check`, and `.github/workflows/platform-posture.yml`; the staging `PLATFORM_POSTURE_EVIDENCE_JSON` record and first successful scheduled run are still required from the operator before this is checked.
- [x] Ensure pull-request builds cannot read production secrets. (`ci.yml` uses read-only permissions and no `secrets.*` or environment; `pnpm ci:workflows` rejects `pull_request` workflows that enter an environment or read secrets.)

## Added after Sprint 1 planning

### TD-007 — Web UI foundation and design system — 5 points

**Added 2026-11-10; unscheduled, awaiting Sprint Review.** Cross-cutting
foundation for every later web feature. The decision is recorded in
[ADR 0003](../../adr/0003-ui-foundation.md) and the rules in
[`docs/technical/design-system.md`](../../technical/design-system.md).

**User story:** As a firm staff member, I want a clear and consistent interface so that I can find my way around TaxDesk and trust what each screen tells me.

- [ ] Adopt a shared component library and design tokens that work under the production content security policy without exceptions.
- [ ] Document the tokens, contrast ratios, typography, layout, and component usage rules.
- [ ] Move the app shell and every existing screen onto the shared components with unchanged behavior and passing accessibility checks.
- [ ] Give every signed-in screen its own URL so back/forward navigation and deep links work, including after sign-in.
- [ ] Ask for confirmation before an action that revokes a user's access.
- [ ] Validate the screens visually on staging at desktop and phone widths.

## Self-hosted distribution — 30 points

**Added 2026-11-20; unscheduled, awaiting Sprint Review.** TaxDesk is now a
product installed once per firm on a server, replacing Cloudflare Pages,
Workers and Hyperdrive. The decisions are recorded in
[ADR 0018](../../adr/0018-self-hosted-distributable-deployment.md) and
[ADR 0019](../../adr/0019-per-install-backups.md). Deliver TD-008 to TD-014 in
order, before Epic 8. TD-015 (least privilege on installs) was added on
2026-12-05 and must also pass before the first firm stores real data. The current Cloudflare staging keeps running until
TD-013 replaces it.

Every story also updates, in the same change, the technical docs, runbooks,
`docs/training/` pages, `assets/uat-data.js` scenarios and `README.md` commands
it affects, and rebuilds the training search index after adding or renaming a
page or heading.

### TD-008 — Node.js runtime — 5 points

**User story:** As an operator, I want the API and web app to run as one ordinary Node.js process so that TaxDesk runs on any server without Cloudflare.

- [x] Run the existing Hono app under `@hono/node-server`, reading configuration from `process.env` validated at startup; replace the Hyperdrive binding with `DATABASE_URL` and one shared postgres-js pool with TLS configurable per install.
- [x] Serve `/api/*`, `/health` and the built web app from the same origin, with client-side routes falling back to the app shell.
- [x] Serve the staff help at `/help/` only after the API confirms the session, with the same behavior the Pages Function has today (signed-out redirect, unpublished pages return no guide content).
- [x] Send every header from `packages/web/public/_headers` (content security policy, frame, content-type, referrer, permissions and opener policies) from Hono middleware, covered by tests.
- [x] Read the client IP only from the one header the configured proxy sets; ignore other forwarded-IP headers. Cover the login throttle with a forged-header test.
- [x] Run the daily sales tax return job (`runScheduledSalesTaxJob`, Epic 10) at 00:05 `Asia/Karachi` from an in-process timer in place of the Workers `scheduled()` handler and cron trigger, with the same behavior and tests, and a missed day repaired by the next run.
- [x] On `SIGTERM`, stop accepting requests, finish in-flight requests, and close the database pool.
- [x] Replace `wrangler dev` with a Node dev server on port 8787 and add `docker-compose.dev.yml` for local PostgreSQL 17; the Vite proxy works unchanged.
- [x] `pnpm verify` and `pnpm test:api-db` pass against the Node entry point.

### TD-009 — Container image and install stack — 3 points

**User story:** As an operator, I want one versioned image and a Compose stack so that every install runs the same software the same way.

- [x] Build one multi-stage image containing the API, the built web app, the migration runner and the operator CLIs, running as a non-root user.
- [x] Provide a Compose project with `app`, `postgres:17` (internal network only, no published port, named volume), `caddy` and a scheduled `backup` service.
- [ ] Support the `direct` edge mode (Caddy obtains Let's Encrypt certificates) and the `cloudflare` edge mode (Full (strict) TLS, `CF-Connecting-IP` trusted only from Cloudflare's ranges).
- [x] Run CI's PostgreSQL service on version 17.
- [ ] Show that `docker compose up` on a clean machine passes `/health`, and that the response headers and client-IP handling match TD-008's tests through Caddy.

### TD-010 — Provisioning and `taxdesk install` — 5 points

**User story:** As an operator, I want to provision a server and install TaxDesk for a new firm with two commands so that onboarding is repeatable and hard to get wrong.

- [ ] `infra/provision.sh` and a cloud-init file set up Ubuntu 24.04 LTS: non-root deploy user, SSH by key only, automatic security updates, a firewall for the chosen edge mode, and Docker. Running the script again on a provisioned server changes nothing.
- [x] `taxdesk install` asks for the domain, edge mode, backup target, image pull token, OneDrive app credentials and Turnstile keys; generates every encryption key; and writes a root-only (`chmod 600`) env file. Secrets are never printed or logged.
- [x] `taxdesk install` starts the stack, runs the migrations and `auth:bootstrap`, and prints the first administrator invitation.
- [x] `taxdesk doctor` reports the version, migration status, disk space, certificate expiry and last backup, and exits non-zero on any failure.
- [x] The CLI reuses the existing `packages/platform` operations code (`ops-cli.ts`, `backup.ts`, `recovery.ts`; `posture.ts` was later deleted with the Cloudflare posture workflow) rather than duplicating it.
- [ ] A fresh install on a disposable server completes and its first administrator can sign in and set up MFA.

### TD-011 — `taxdesk upgrade` and `rollback` — 5 points

**User story:** As an operator, I want upgrades that back up first and can be undone so that a bad release never loses a firm's data.

- [x] `taxdesk upgrade <version>` refuses an image whose signature does not verify.
- [x] It takes an encrypted pre-upgrade backup and stops if the backup fails.
- [x] It pulls the pinned image, runs the migrations as a one-off container, replaces the app container, and waits for `/health` before reporting success.
- [x] If the upgrade fails before any migration runs, it returns to the previous image automatically.
- [x] `taxdesk rollback` restores the pre-upgrade backup and the previous image after the operator confirms, and verifies the result with a recovery snapshot.
- [ ] Demonstrated on vendor staging: an upgrade with a deliberately failing migration, then a successful rollback.

### TD-012 — Per-install backups and alerts — 3 points

**User story:** As a firm owner, I want my data backed up off the server every day, in a way an attacker on the server cannot undo, so that a lost or compromised server does not lose my records.

- [x] The `backup` service runs the existing export daily to the install's own S3-compatible target (endpoint, bucket, credentials and `BACKUP_ENCRYPTION_KEY` per install).
- [ ] The install's credential can upload but not delete or overwrite; the onboarding runbook configures bucket retention or object lock of at least 35 days, and the restore runbook is updated to match.
- [x] A failed or stale export, low disk space and certificate expiry raise an alert on the install's configured email or webhook channel, and appear in `taxdesk doctor`.
- [x] A restore from the target to a disposable install passes `restore-verify`.

### TD-013 — Release pipeline and vendor staging — 3 points

**User story:** As the vendor, I want CI to publish signed releases and nothing else so that installs are updated only by an operator, and every release is proven on staging first.

- [ ] On a version tag, CI builds the image, signs it with cosign, pushes it to the private GitHub Container Registry, and publishes a GitHub Release with the install bundle and changelog. No workflow holds a server credential or connects to an install, and `pnpm ci:workflows` enforces that.
- [x] Release candidates (`vX.Y.Z-rc.N`) and final releases are distinct, and the release runbook promotes a candidate only after it passes on vendor staging.
- [ ] Vendor staging is installed with `taxdesk install` on its own server at a hostname on the vendor's domain, and `ci:staging-smoke` passes against it.
- [ ] Vendor staging's OneDrive redirect URI and Turnstile widget are configured, and the UAT testers are given the new URL.

### TD-014 — Remove Cloudflare — 3 points

**User story:** As an engineer, I want the Cloudflare code and workflows gone so that there is one supported way to run TaxDesk.

- [x] Delete both `wrangler.toml` files (with the cron trigger), the Pages Function, `_headers`, `wrangler`, `@cloudflare/workers-types`, the Hyperdrive code path, and the `deploy:*` and `dev:api` scripts. (`dev:api` was kept: it now runs the Node dev server from TD-008, not wrangler.)
- [x] Delete `deploy-staging.yml`, `backup-export.yml` and `platform-posture.yml`; `taxdesk doctor` and install alerts cover their checks.
- [x] Rewrite `ci:config-posture` to check the Compose and env setup instead of `wrangler.toml`.
- [ ] Delete the Cloudflare staging Worker, Pages project and Hyperdrive configuration after TD-013 passes.
- [x] Publish the new-firm onboarding runbook (server, domain, edge mode, bucket, Turnstile widget, pull token, Entra redirect URI) and a fleet inventory template.
- [x] Update `docs/technical/architecture.md`, `environments.md` and `ci.md`, turn `docs/guides/staging-deployment.md` into the install and upgrade guide (now [`docs/guides/install-and-upgrade.md`](../../guides/install-and-upgrade.md)), and remove remaining Cloudflare hosting references from `docs/training/` and `README.md`.

### TD-015 — Least privilege on installs — 3 points

**Added 2026-12-05 by the Product Owner, from the Epic 0 `/verify-epic` audit; unscheduled.**
Deliver before the first firm stores real data. Today the `app` container loads
the install's whole env file, so it holds the backup target, SMTP and registry
credentials and `BACKUP_ENCRYPTION_KEY`. It also connects to PostgreSQL as the
`taxdesk` role, which owns the database. That loses the least-privilege
database role TD-006 had on managed PostgreSQL.

**User story:** As a firm owner, I want each part of my install to hold only the
secrets and database rights it needs so that a flaw in the web-facing app cannot
reach my backups or change the database schema.

- [ ] The `app` container receives only the settings the API reads. The backup target, SMTP, alert webhook, registry credentials and `BACKUP_ENCRYPTION_KEY` go only to the services that use them. `taxdesk install` writes the env files root-only (`chmod 600`), and `taxdesk upgrade` migrates an existing install to the split without changing its values.
- [ ] Migrations and `auth:bootstrap`/`auth:recover` run as the database-owning role. The app connects as a separate application role that is not a superuser, does not own the database or its objects, cannot create databases or roles, and has only the table, sequence and function privileges the API needs. Existing installs get the role on upgrade.
- [ ] The append-only guarantees still hold under the application role: case-status history, audit events, and finalized invoices, payments and reversals stay protected by the existing triggers. The role cannot drop or disable those triggers.
- [ ] The backup and restore jobs run with a role that can read everything for `pg_dump` and restore through the owning role. `restore-verify` and `taxdesk rollback` still pass.
- [ ] `taxdesk doctor` and `ci:db-posture` fail when the app connects as a superuser or as the database owner. `ci:config-posture` fails when the app service would receive a backup, SMTP or registry secret. Each check has a failing-fixture test.
- [ ] `pnpm test:api-db` runs the API against the application role, not the owner.
- [ ] Update `docs/technical/environments.md`, the install and upgrade guide, the onboarding runbook, `docs/training/reference/security-data-handling.html` and the UAT scenarios.

## Exit criteria

- Staging loads a web shell that successfully receives an API health response.
- A clean managed development database can migrate to the latest version.
- CI blocks a deliberately failing check.
- The OneDrive spike has a documented pass/fail outcome.
