---
title: "ADR 0011: Independent backups run on each install"
status: proposed
version: 1.0
owners: [product, engineering]
last_reviewed: 2026-11-20
related:
  - ./0009-data-import-and-independent-backups.md
  - ./0010-self-hosted-distributable-deployment.md
  - ../guides/backup-and-restore.md
---

# ADR 0011: Independent backups run on each install

Status is `proposed` until the Product Owner accepts it in Sprint Review. When
accepted, it replaces decision 7 of
[ADR 0009](0009-data-import-and-independent-backups.md): where the backup job
runs, and where its exports go. The rest of ADR 0009 stands. That includes the
export format, AES-256-GCM encryption under `BACKUP_ENCRYPTION_KEY`, the
manifest, and number-based restore verification.

## Context

ADR 0009 runs the daily export from GitHub Actions, which connects to managed
PostgreSQL and uploads to one Cloudflare R2 bucket. Under
[ADR 0010](0010-self-hosted-distributable-deployment.md), PostgreSQL runs
inside each install with no public port, and CI never connects to a server.
Because the database now shares a server with the app, a backup that stays on
that server is not a backup.

## Decisions

1. **The export runs on the install.** A scheduled `backup` service in the
   install's Compose project runs the existing `ops:backup-export` logic
   (`pg_dump`, encryption, manifest) every day. `taxdesk backup` runs the same
   job on demand. `taxdesk upgrade` runs it before every upgrade.
2. **Each install has its own S3-compatible target.** The endpoint, bucket and
   credentials are per-install settings, so any S3-compatible service works
   (Cloudflare R2, Backblaze B2, Amazon S3, Wasabi). Vendor-hosted firms get a
   separate bucket each. A self-hosting firm brings its own. Every install has
   its own `BACKUP_ENCRYPTION_KEY`.
3. **The install's key can only add backups.** The credential on the server
   can upload objects but cannot delete or overwrite them. The bucket enforces
   retention, by object lock or a retention rule of at least 35 days. An
   attacker who takes over the server cannot destroy the backups.
4. **Health is checked on the install.** `taxdesk doctor` reports the latest
   manifest's status and age. The install's alert channel (email or webhook)
   fires when an export fails or the latest one is stale. This replaces the
   scheduled `platform-posture.yml` and `backup-export.yml` workflows. The
   vendor's external uptime check confirms the install is reachable.
5. **Server snapshots are a second layer.** Daily provider snapshots of the
   server are enabled for every vendor-hosted install.

## Consequences

- The vendor no longer sees every install's backup health in one place. The
  fleet inventory records each install's bucket, and alerts come from each
  install.
- Losing an install's `BACKUP_ENCRYPTION_KEY` makes that install's exports
  unreadable. The key is kept in the operator's offline key store for every
  install, as ADR 0009 already requires.
- Pruning old exports is done by the bucket's retention rule, not by the
  install, because the install's credential cannot delete.
- The recovery point is still one day. The point-in-time recovery question in
  ADR 0010's consequences applies here too.
