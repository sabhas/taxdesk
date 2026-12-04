---
title: "ADR 0018: Self-hosted distributable deployment on Node.js and PostgreSQL"
status: accepted
version: 1.0
owners: [product, engineering]
last_reviewed: 2026-12-05
related:
  - ../taxdesk-implementation-plan.md
  - ../product/prd/epic-00-foundation-and-platform.md
  - ../technical/architecture.md
  - ../technical/environments.md
  - ../technical/ci.md
  - ./0009-data-import-and-independent-backups.md
  - ./0019-per-install-backups.md
---

# ADR 0018: Self-hosted distributable deployment on Node.js and PostgreSQL

Status is `accepted`: the Product Owner approved it on 2026-12-05. The Product Owner accepts that, until continuous WAL archiving is added, the recovery point is one day. Continuous archiving must be decided again before the first firm stores real data. It replaces the hosting choices in the
[implementation plan](../taxdesk-implementation-plan.md): Cloudflare Pages,
Cloudflare Workers, Hyperdrive and managed PostgreSQL.

## Context

TaxDesk runs as a Hono Worker behind a Cloudflare Pages site, and reaches
managed PostgreSQL through Hyperdrive. Staging is live on that setup;
production has never been deployed.

Two things have changed:

1. **TaxDesk is a product sold to many tax firms.** Each firm still gets its
   own deployment, but deployments must be repeatable by an operator: some on
   servers the vendor runs, some on servers a firm runs itself.
2. **The Workers runtime adds friction for little benefit at this scale.**
   Examples are the PBKDF2 iteration cap (ADR 0001), the Hyperdrive TLS
   workaround, a per-request database client, and local development that
   differs from production.

The code is only lightly tied to Cloudflare. The API is a plain Hono app whose
only binding is Hyperdrive, and its crypto uses Web Crypto, which Node 22
provides. The rest of the coupling is configuration, CI and documentation:
both `wrangler.toml` files, the Pages Function that routes `/api/*` and gates
`/help/`, `_headers`, the deploy workflows, and the configuration posture
check.

## Decisions

1. **One install per firm, run by an operator.** The "one deployment, one
   firm" rule is unchanged. An install is one server running one Docker
   Compose project. Most firms are vendor-hosted on a server of their own; a
   firm may self-host with the same installer and release artifacts.
2. **PostgreSQL 17 is the only supported database.** It runs on the same
   server as the app. The existing hand-written migrations (plpgsql triggers,
   partial indexes, `jsonb`, row locks, a deferrable constraint), the custom
   migration runner and the checksum manifest are unchanged. Supporting
   several SQL engines is rejected: every migration and immutability guard
   would need a second implementation and a second test matrix. CI's
   PostgreSQL service uses the same major version.
3. **One Node.js process serves the API and the web app.** The existing Hono
   app runs under `@hono/node-server`. It serves `/api/*`, `/health`, the
   built Vite app, and the session-gated staff help at `/help/`, all from one
   origin, so the session cookie and the mutation origin check need no
   changes. Configuration comes from `process.env` instead of Worker
   bindings. The database is reached through one shared postgres-js pool
   (`DATABASE_URL`) instead of a client per request. The process drains
   in-flight requests and closes the pool on `SIGTERM`. The same process runs
   the daily sales tax return job (Epic 10) from an in-process timer at 00:05
   `Asia/Karachi`, replacing the Workers cron trigger. The job is already
   idempotent and repairs a missed day on its next run, and an install runs a
   single app container, so no job lock is needed.
4. **Security headers are set by the app.** The rules in
   `packages/web/public/_headers` become Hono middleware with tests, so every
   install sends the same headers whatever proxy is in front.
5. **The install stack.** Docker Compose runs:
   - `app`, the TaxDesk image;
   - `postgres:17`, on the internal network only, with no published port and
     its data in a named volume;
   - `caddy`, the TLS edge;
   - a scheduled `backup` job (see [ADR 0019](0019-per-install-backups.md)).

   Administrators reach PostgreSQL only through an SSH tunnel.
6. **Two edge modes.**
   - **`direct`** (the default): Caddy gets Let's Encrypt certificates, and
     the firewall allows 80/443 from anywhere.
   - **`cloudflare`**: the firm's domain uses the Cloudflare proxy with "Full
     (strict)" TLS, and the firewall allows 80/443 only from Cloudflare's
     published IP ranges.

   In both modes Caddy sets one client-IP header that the app trusts, and it
   accepts `CF-Connecting-IP` only from Cloudflare's ranges. The app ignores
   any other forwarded-IP header, so the login throttle cannot be bypassed by
   forging one.
7. **Servers are provisioned by a repeatable script.** `infra/provision.sh`
   plus a cloud-init file target Ubuntu 24.04 LTS. The script creates a
   non-root deploy user, allows SSH by key only, enables automatic security
   updates, configures the firewall for the chosen edge mode, and installs
   Docker. Running it again on a provisioned server changes nothing.
8. **Secrets live on the server.** Each install has one env file, readable
   only by root (`chmod 600`), that the installer generates. It holds every
   encryption key, which the installer creates; the Turnstile, OneDrive and
   backup credentials; and the image pull token. Secrets are never stored in
   CI or in the repository.
9. **An operator CLI, `taxdesk`, runs installs and upgrades.** It runs on the
   server:
   - **`install`** asks for the domain, edge mode, backup target, pull token,
     OneDrive app credentials and Turnstile keys. It generates the keys,
     writes the env file, starts the stack, runs the migrations and
     `auth:bootstrap`, and prints the first administrator invitation.
   - **`upgrade <version>`** checks the release signature, takes a
     pre-upgrade encrypted backup, pulls the pinned image, runs the migrations
     as a one-off container, replaces the app container, and waits for
     `/health`. If it fails before any migration runs, it returns to the
     previous image.
   - **`rollback`** restores the pre-upgrade backup together with the previous
     image, after the operator confirms. Migrations stay forward-only.
   - **`doctor`** reports the version, migration status, disk space,
     certificate expiry and the last backup.

   Each install sends its own alerts, by email or webhook, for a failed
   backup, low disk space and certificate expiry.
10. **CI publishes releases and never deploys.** GitHub Actions runs the full
    verify on every change. On a version tag it builds the image, signs it
    with cosign, pushes it to a private GitHub Container Registry, and
    publishes a GitHub Release. The release holds the install bundle (Compose
    files, the `taxdesk` CLI, the provisioning script) and the changelog. No
    workflow holds a server credential or connects to any install.
11. **Distribution and release channels.** Images are private. Each install
    gets its own read-only, revocable pull token. Release candidates
    (`vX.Y.Z-rc.N`) go to the vendor's staging install first, and only a
    promoted `vX.Y.Z` is installed at firms. Vendor staging is an ordinary
    install on its own server at a hostname on the vendor's domain. It is
    upgraded with the same CLI, and the operator runs `ci:staging-smoke`
    against it. Nothing on the old Cloudflare staging is migrated: it is
    deleted once vendor staging passes the smoke suite.
12. **Integrations are configured per install.** Each firm gets its own
    Turnstile widget. Vendor-hosted firms use the vendor's multi-tenant
    Microsoft Entra app, with each firm's redirect URI added. A self-hosting
    firm may register its own app; `ONEDRIVE_CLIENT_ID` and its secret are
    already per-install settings.
13. **No phone-home.** An install sends nothing to the vendor except its
    backups, which go to its own bucket. The vendor keeps a fleet inventory
    (firm, hostname, version, backup bucket, uptime monitor) and an external
    `/health` uptime check for each install.
14. **Workers support is removed.** The project removes:
    - both `wrangler.toml` files (including the cron trigger), the Pages
      Function and `_headers`;
    - `wrangler` and `@cloudflare/workers-types`;
    - the Hyperdrive code path;
    - the Cloudflare deploy scripts and workflows.

    The configuration posture check validates the Compose and env setup
    instead. Only the Hono code itself stays portable.

## Consequences

- **Point-in-time recovery is lost.** The managed PostgreSQL provider gave
  point-in-time recovery; a self-hosted database does not. Without further
  work, recovery points are the daily encrypted export and the provider's
  server snapshots, so up to a day of data can be lost. Before the first firm
  stores real data, the Product Owner must either accept that recovery point
  or approve continuous WAL archiving (for example pgBackRest or WAL-G) to the
  install's backup target as a follow-up story.
- The vendor now operates servers. OS updates, disk space, certificates and
  PostgreSQL major-version upgrades are the vendor's (or the self-hosting
  firm's) responsibility. Major upgrades are a dump and restore, rehearsed on
  vendor staging first.
- A deploy restarts the single app container, so requests fail for a few
  seconds. Firm deploys are scheduled outside working hours.
- The PBKDF2 cap in ADR 0001 no longer comes from the runtime. Raising it is a
  separate change with its own superseding ADR.
- Onboarding a firm needs a server, a domain, a backup bucket, a Turnstile
  widget, a pull token, and a redirect URI in the Entra app. The onboarding
  runbook lists them.
- Development, staging and firm installs all run the same image and
  PostgreSQL version. Local development runs the API with `tsx watch` on port
  8787 and PostgreSQL from `docker-compose.dev.yml`.
- A licence server, a fleet dashboard and zero-downtime deploys are out of
  scope.
