# Changelog

All notable changes to TaxDesk releases are recorded here. Each release has a
`## [X.Y.Z]` section; the release workflow publishes that section as the GitHub
Release notes and refuses a final release without one. Release candidates
(`vX.Y.Z-rc.N`) use the `## [X.Y.Z]` section if it exists, otherwise
`## [Unreleased]`. See `docs/guides/release.md`.

## [Unreleased]

### Self-hosted distribution (Epic 0, ADR 0018 and ADR 0019)

TaxDesk now runs as one container image on each firm's own server, replacing
the Cloudflare Workers, Pages and Hyperdrive deployment.

- **Node.js runtime (TD-008).** The API, the web app and the staff help are
  served by one Node.js process from one origin. Security headers come from the
  app, the client IP is read only from the one header the proxy sets, and the
  daily sales tax job runs from an in-process timer at 00:05 Asia/Karachi.
- **Container image and install stack (TD-009).** One multi-stage image holds
  the server, the built web app, the migration runner and the operator CLIs,
  running as a non-root user. The Compose project runs the app, PostgreSQL 17
  (internal network only), Caddy (`direct` or `cloudflare` edge mode) and a
  scheduled backup service.
- **Provisioning and `taxdesk install` (TD-010).** A provisioning script sets up
  Ubuntu 24.04 LTS, and the `taxdesk` host CLI installs a firm, generates its
  keys and reports health with `taxdesk doctor`.
- **`taxdesk upgrade` and `rollback` (TD-011).** Upgrades verify the image
  signature, take an encrypted backup first and wait for health; a rollback
  restores the pre-upgrade backup and image.
- **Per-install backups and alerts (TD-012).** Each install exports daily to
  its own S3-compatible bucket and alerts on a failed or stale export, low disk
  space or an expiring certificate.
- **Release pipeline (TD-013).** A version tag builds the image for
  `linux/amd64` and `linux/arm64` servers, pushes it to
  GitHub Container Registry, signs it with cosign (keyless) and publishes a
  GitHub Release with the install bundle and these notes. `-rc.N` tags are
  prereleases proven on vendor staging before the final tag. No workflow holds a
  server credential or connects to an install.
- **Cloudflare hosting removed (TD-014).** The Worker entry, Hyperdrive code
  path, Pages Function, `_headers`, `wrangler` configuration and the staging
  deploy, backup export and posture workflows are gone. `pnpm ci:config-posture`
  now checks the Compose stack and env example. Cloudflare remains available
  only as an optional proxy in front of an install (`EDGE_MODE=cloudflare`) and
  for Turnstile.
