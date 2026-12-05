---
title: TaxDesk technical architecture
status: accepted
version: 2.0
owners: [engineering]
last_reviewed: 2026-12-05
related:
  - ../taxdesk-implementation-plan.md
  - data-model.md
  - environments.md
  - ../adr/0018-self-hosted-distributable-deployment.md
  - ../adr/0019-per-install-backups.md
---

# Technical architecture

## System map

One install per firm, on the firm's own server
([ADR 0018](../adr/0018-self-hosted-distributable-deployment.md)):

```text
Browser ── HTTPS ──► Caddy (TLS; direct or Cloudflare-proxied edge)
                       │ one client-IP header (X-TaxDesk-Client-IP)
                       ▼
                     app container: one Node.js process (Hono)
                       ├── React web app and staff help (same origin)
                       ├── authentication and permission middleware
                       ├── domain services
                       ├── repositories ─────► PostgreSQL 17 container
                       │                       (internal network only)
                       ├── document storage port ─► OneDrive adapter
                       ├── daily sales tax job (in-process timer)
                       └── audit, idempotency, logs
                     backup container ──► the firm's own S3-compatible bucket
```

## Module boundaries

| Layer | Owns | Must not own |
| --- | --- | --- |
| Shared package | Zod contracts, IDs, errors, public DTOs | database access or secrets |
| Domain services | workflow, billing, authorization decisions | HTTP or React rendering |
| Repositories | PostgreSQL queries and transaction boundaries | business-rule interpretation |
| API routes | authentication, input parsing, response mapping | balances or direct provider behavior |
| Web features | accessible forms, lists, state, user feedback | permission enforcement or financial calculations |
| Provider adapters | OneDrive/Graph protocol behavior | case or invoice business rules |

## Non-negotiable boundaries

- Authorization is based on the authenticated user's assigned roles and permissions; requests do not supply an authorization scope.
- The web client never connects to PostgreSQL or provider integrations directly; it uses only the authenticated API.
- All money, workflow transitions, and mutable records are committed by the API.
- Every mutating request carries a request ID; material changes also produce an append-only audit event.
- Repositories use PostgreSQL, but service interfaces are database-agnostic.
- Document storage is accessed only through `DocumentStorageProvider`.
- Provider tokens and encryption keys remain deployment secrets and are never returned by APIs.
- All timestamps are stored in UTC; presentation uses the firm timezone configured for this deployment.

## Deployment topology

- Each firm runs its own install: one Docker Compose project on its own server
  with `app` (the TaxDesk image), `postgres:17`, `caddy` and `backup`
  ([ADR 0018](../adr/0018-self-hosted-distributable-deployment.md)). There is
  no shared hosting and no `organization_id`: one install serves exactly one firm.
- The `app` container runs one Node.js process that serves `/api/*`, `/health`,
  the built web app and the session-gated staff help from the same origin,
  sends every security header itself, and runs the daily sales tax job from an
  in-process timer. It runs as a non-root user with a read-only filesystem.
- PostgreSQL is reachable only on the Compose internal network; it publishes no
  port. The app uses one shared connection pool.
- Caddy terminates TLS. In `direct` edge mode it obtains Let's Encrypt
  certificates; in `cloudflare` edge mode the firm's zone is proxied by
  Cloudflare with Full (strict) TLS and Caddy trusts `CF-Connecting-IP` only
  from Cloudflare's ranges. Either way the app reads the client address only
  from the one header Caddy sets.
- Local development runs the Vite web app and the Node API dev server
  (`pnpm dev:api`) against local PostgreSQL 17 (`docker-compose.dev.yml`) or a
  dedicated development database with synthetic data only.
- Vendor staging is an ordinary install on the vendor's own server, used to
  prove each release candidate before it is promoted. It uses synthetic data only.
- Releases are signed images published by CI; CI never deploys. An operator
  upgrades each install with `taxdesk upgrade <version>`, which verifies the
  signature, backs up first and runs the forward-only migrations as a one-off
  container before replacing the app ([release runbook](../guides/release.md)).
- Feature flags protect incomplete or pilot-only capabilities.
- Each install's `backup` service writes a daily encrypted export to the firm's
  own S3-compatible bucket with retention or object lock
  ([ADR 0019](../adr/0019-per-install-backups.md)).
- A failed or stale backup, low disk space and certificate expiry alert the
  install's configured email or webhook channel and appear in `taxdesk doctor`.
