---
title: "Release note: Epic 0 self-hosted distribution"
status: draft
version: 0.1
owners: [product, engineering]
last_reviewed: 2026-12-05
related:
  - ../prd/epic-00-foundation-and-platform.md
  - ../../adr/0018-self-hosted-distributable-deployment.md
  - ../../adr/0019-per-install-backups.md
  - ../../guides/install-and-upgrade.md
  - ../../guides/new-firm-onboarding.md
  - ../../guides/release.md
---

# Release note: Epic 0 self-hosted distribution (TD-008–TD-014)

Draft. The work is implemented and audited locally (`/verify-epic`, 2026-12-05);
30 of 40 acceptance criteria are verified. It is not accepted until the
external steps listed at the end pass on vendor staging and in Sprint Review.

## What changes for users

Nothing on screen. Staff sign in, use the app and open `/help/` exactly as
before. Each firm now reaches TaxDesk at its own hostname on its own server.
The old Cloudflare staging URL stops receiving updates; UAT testers get the
vendor staging URL once it is installed.

## What operators can do

- **Provision a server** with `infra/provision.sh` (or `infra/cloud-init.yaml`)
  on Ubuntu 24.04 LTS: deploy user, SSH by key only, automatic security
  updates, a firewall for the `direct` or `cloudflare` edge mode, Docker and
  cosign. Running it again changes nothing.
- **Install a firm** with `taxdesk install`: it asks for the domain, edge mode,
  backup target, pull token, OneDrive and Turnstile credentials and alert
  channel; generates every key; writes `/opt/taxdesk/taxdesk.env` (root only,
  mode 600); starts the stack; runs migrations and `auth:bootstrap`; and prints
  the first administrator invitation. Secrets are never printed.
- **Check health** with `taxdesk doctor`: version, migration status, disk space,
  certificate expiry and the last backup; it exits non-zero on any failure.
- **Upgrade** with `taxdesk upgrade <version>`: it refuses an image whose cosign
  signature does not match the release workflow for that exact tag, takes an
  encrypted pre-upgrade backup, runs migrations in a one-off container and waits
  for `/health`. A failure or interrupt before migrations start returns to the
  previous image automatically.
- **Roll back** with `taxdesk rollback`: after the operator types the domain to
  confirm, it restores the pre-upgrade backup and the previous image and checks
  the result against the pre-upgrade recovery snapshot.
- **Back up and restore:** the `backup` service exports daily (02:00
  Asia/Karachi by default, a missed day is repaired on start) to the install's
  own S3-compatible bucket with an upload-only credential; `taxdesk backup` runs
  it on demand and `taxdesk restore` restores from the bucket. A failed or stale
  export, low disk space or an expiring certificate alerts by email or webhook.

## Data changes

- No migrations. The database schema is unchanged.
- PostgreSQL 17 is the only supported version (CI included). Each install's
  data lives in the `postgres` named volume; the latest local backup manifest,
  alert state and upgrade record live in the `taxdesk-state` volume.
- The recovery point is one day (the daily export) until continuous WAL
  archiving is decided, which must happen before the first firm stores real data.

## Operational actions

1. Protect `v*` tags and set GitHub Container Registry access so each install
   gets its own read-only, revocable pull account.
2. Tag the first release candidate (`vX.Y.Z-rc.1`, with a `CHANGELOG.md`
   section) and confirm `release.yml` publishes a signed image and bundle.
3. Provision vendor staging, run `taxdesk install`, configure its OneDrive
   redirect URI and Turnstile widget, run `pnpm ci:staging-smoke` against it, and
   give the UAT testers the new URL.
4. On vendor staging, demonstrate an upgrade with a deliberately failing
   migration followed by `taxdesk rollback`.
5. Confirm a real bucket refuses delete and overwrite with the install's
   credential (object lock or a retention rule of at least 35 days), and that
   email alerts arrive through a real SMTP relay.
6. After vendor staging passes, delete the Cloudflare staging Worker, Pages
   project and Hyperdrive configuration, and the old GitHub secrets
   ([release runbook](../../guides/release.md)).
7. Deliver TD-015 (least privilege on installs) before the first firm stores
   real data. Until then the app container receives the backup, SMTP and
   registry secrets and connects as the database-owning role.

## Removed

The Worker entry and Hyperdrive code path, both `wrangler.toml` files and the
cron trigger, the Pages Function, `_headers`, `wrangler` and
`@cloudflare/workers-types`, the `deploy:*` scripts, the `deploy-staging.yml`,
`backup-export.yml` and `platform-posture.yml` workflows, and the managed
PostgreSQL posture check (`posture.ts`, `ci:backup-check`). `pnpm dev:api` stays
and runs the Node dev server.
