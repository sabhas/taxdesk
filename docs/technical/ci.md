---
title: Continuous integration and release pipeline
status: accepted
version: 2.0
owners: [engineering, operations]
last_reviewed: 2026-12-05
related:
  - environments.md
  - migrations.md
  - ../guides/release.md
  - ../adr/0018-self-hosted-distributable-deployment.md
  - ../product/prd/epic-00-foundation-and-platform.md
  - ../product/definition-of-done.md
---

# Continuous integration and release pipeline

CI checks every change and publishes signed releases. It does nothing else: no
workflow deploys, holds a server credential or connects to an install
([ADR 0018](../adr/0018-self-hosted-distributable-deployment.md)). Each firm's
install is upgraded by an operator on its own server with `taxdesk upgrade`
([release runbook](../guides/release.md)). Two GitHub Actions workflows exist:

| Workflow | Trigger | Purpose |
| --- | --- | --- |
| `.github/workflows/ci.yml` | Pull request, push to `main`, manual, called by `release.yml` | Install, type check, lint, format, tests, migration checksums, clean-database migrations, secret scans, workflow and install-config policy, build |
| `.github/workflows/release.yml` | Push of a `v*` tag | TD-013: validate the tag, pass the CI gate; for a candidate build, push and sign the image (cosign keyless); for a final release promote the candidate's signed digest and sign it again; publish a GitHub Release with the install bundle and changelog |

The Cloudflare-era `deploy-staging.yml`, `backup-export.yml` and
`platform-posture.yml` were removed in TD-014. Their checks now run on each
install: `taxdesk doctor` and the install's own alerts cover migration status,
backups and health ([backup-and-restore.md](../guides/backup-and-restore.md)).

## Required checks

Configure branch protection for `main` with these required status checks and no
bypass:

- `Quality gates`
- `Clean database migrations`
- `Secret history scan`

Protect release tags too: in the repository's tag rules, allow only maintainers
to create `v*` tags, and block their deletion and update.

## Jobs and gates

### Quality

| Step | Command | Purpose |
| --- | --- | --- |
| Install | `pnpm install --frozen-lockfile` | Reproducible dependency graph |
| Types | `pnpm typecheck` | Strict TypeScript across the workspace |
| Lint | `pnpm lint` | ESLint plus package-boundary rules |
| Format | `pnpm format:check` | Prettier check, no auto-fix in CI |
| Tests | `pnpm test` | Unit and component tests in every package |
| Migration history | `pnpm db:migrate:verify` | Checksums match the committed manifest |
| Secrets | `pnpm ci:secrets` | Scans tracked files for secrets and forbidden credential files |
| Install config | `pnpm ci:config-posture` | Checks the install bundle: Compose stack, env example and Caddy edge (below) |
| Workflow policy | `pnpm ci:workflows` | Enforces the CI and release rules in this document |
| Gate proof | `pnpm ci:selftest` | Fails if a secret, unsafe workflow, server-access workflow, unsafe install stack or over-privileged plaintext database session is *not* rejected |
| Build | `pnpm build` | Every package builds |

`pnpm verify` runs the same gates locally.

### Clean database migrations

A disposable PostgreSQL service (`postgres:17`, the same major version as the install
stack and `docker-compose.dev.yml`; ADR 0018) runs the forward-only migration suite:

1. `pnpm db:migrate:verify` checks the committed checksum manifest.
2. `pnpm db:migrate` applies every migration to a database that did not exist
   before the job.
3. `pnpm db:migrate:status --check` fails if anything is still pending.
4. `pnpm test:migrations` runs the PostgreSQL integration suite, including
   idempotent re-runs, checksum drift, and rollback of a failing migration, and the
   database roles suite (TD-015): `deploy/database-roles.sql` gives the app role row
   privileges only, and the app role cannot disable, drop or bypass a trigger,
   truncate, change the schema or read the migration ledger.
5. `pnpm test:api-db` runs the repository and Node server integration suites. Each
   suite migrates as the owner, then runs the API as an application role created by
   `deploy/database-roles.sql`, so a query an install's app role may not run fails in
   CI.

The CI database is `taxdesk_migrations_test`; the integration suite refuses to
run against a database name that does not end in `_test`.

### Secret scanning

Two independent scans run for every change:

1. `gitleaks` scans the full Git history (`fetch-depth: 0`). A reviewed false
   positive is excepted only by its exact finding fingerprint in
   `.gitleaksignore`, with a comment explaining why; fix the source as well so
   new commits do not repeat it.
2. `pnpm ci:secrets` scans every tracked file with high-confidence rules
   (private-key blocks, cloud and GitHub tokens, JWTs, generic credential
   assignments) and rejects tracked `.env`, `.dev.vars`, a filled-in
   `taxdesk.env` (only `deploy/taxdesk.env.example` may be committed),
   private-key files, and `.wrangler/` state.

Neither scanner prints a matched value. Findings contain only the file path,
line number, and rule ID. Documented placeholders such as `<generated>` and
`<password>` are allowed.

### Install config posture

`pnpm ci:config-posture` reads `deploy/compose.yml`,
`deploy/taxdesk.env.example` and `deploy/caddy/Caddyfile`. The rules are
generic, so a new service or env variable is checked without editing the gate:

| Check | Rule |
| --- | --- |
| `POSTGRES_NO_PUBLISHED_PORT` | The PostgreSQL service publishes no port and does not use a host network mode. |
| `POSTGRES_INTERNAL_NETWORK_ONLY` | PostgreSQL joins only networks declared `internal: true`. |
| `APP_CONTAINERS_HARDENED` | Every service running the TaxDesk image is `read_only`, drops `ALL` capabilities, sets `no-new-privileges` and does not run as root. |
| `NO_PRIVILEGED_CONTAINERS` | No service is privileged, shares the host network or PID namespace, or mounts the Docker socket. |
| `IMAGE_PINNED_BY_VARIABLE` | The TaxDesk image comes only from `${TAXDESK_IMAGE}`, and the example pins a version, never `latest`. |
| `THIRD_PARTY_IMAGES_PINNED` | Every other image names an explicit tag or digest that is not `latest`. |
| `ENV_VARIABLES_DOCUMENTED` | Every `${VAR}` in `compose.yml` is assigned in the env example (a variable with a default may instead be named in a comment). |
| `ENV_EXAMPLE_PLACEHOLDERS_ONLY` | Every key, secret, password or token in the example is empty or a `<placeholder>`, and the secret scanner finds nothing. |
| `COMPOSE_NO_INLINE_SECRETS` | `compose.yml` never sets a secret or a URL password literally. |
| `SERVICE_SECRETS_SCOPED` | TD-015: the `app` and `backup` services load no `env_file`, and neither receives (as an environment key or a variable interpolated anywhere in its definition) a secret the settings table in `packages/platform/src/install/settings.ts` gives to another service. For the app that means no backup target, SMTP, webhook, registry or owner credential and no `BACKUP_ENCRYPTION_KEY`. |
| `SERVICE_DATABASE_ROLES` | TD-015: the `app` and `backup` services' `DATABASE_URL` names a role other than PostgreSQL's `POSTGRES_USER` (the owner) and `postgres`. |
| `CLIENT_IP_HEADER_CONSISTENT` | Caddy sets exactly one client-address header (`header_up … {client_ip}`) and the app's `CLIENT_IP_HEADER` names the same header. |

## Workflow policy

`pnpm ci:workflows` (`packages/platform/src/workflow-policy.ts`) requires
`ci.yml` and `release.yml` and rejects, in any workflow:

- `pull_request_target`;
- a `pull_request` workflow with `environment:` or `secrets.*`;
- a workflow that reads secrets outside an environment;
- write permissions at the top level, and any write scope except `contents`,
  `packages` and `id-token`, which only `release.yml` may request;
- floating action refs (`@main`, `@latest`, or any non-tag/non-SHA ref);
- **server access (TD-013):** `ssh`, `scp`, `sftp`, `rsync`, `sshpass`,
  `ssh-keyscan`, `kubectl`, `helm`, `docker -H`, `DOCKER_HOST`,
  `docker context` or `wrangler` in any step (comments are ignored); an action
  whose name mentions ssh, scp, rsync, kube, helm, ansible, terraform,
  wrangler, cloudflare, deploy or remote; and any secret whose name contains
  `SSH`, `HOST`, `SERVER`, `DEPLOY`, `DATABASE_URL`, `KUBE`, `CLOUDFLARE`,
  `PRIVATE_KEY` or `PASSWORD`.

`ci.yml` must run every quality command above and read no secret. `release.yml`
must run only on pushed `v*` tags, validate the tag with `pnpm ci:release-tag`,
call the `ci.yml` gate, push to `ghcr.io`, promote a final tag with
`docker buildx imagetools create`, run `cosign sign` (never with `--key`) and
`cosign verify`, publish with `gh release create`, read no stored
secret, and pin every action to a full commit SHA.

## Release workflow

`release.yml` has three jobs:

1. **Validate the release tag** (read-only, full history and tags). `pnpm
   ci:release-tag` accepts only `vX.Y.Z` (final) and `vX.Y.Z-rc.N`
   (candidate), and finds the notes in [`CHANGELOG.md`](../../CHANGELOG.md): a
   final release needs its own `## [X.Y.Z]` section; a candidate falls back to
   `## [X.Y.Z]`, then `## [Unreleased]`. For a final tag it reads
   `git tag --points-at HEAD` (`RELEASE_TAGS_AT_COMMIT`) and picks the
   `vX.Y.Z-rc.N` with the highest `N` on the same commit as the candidate to
   promote (`PROMOTION_CANDIDATE`). A bad tag shape, missing notes or a final
   tag with no candidate on its commit stops the release.
2. **CI gate**: the whole of `ci.yml`, called as a reusable workflow.
3. **Build, sign and publish**, the only job with write scopes (`contents`,
   `packages`, `id-token`). It installs no npm packages on the runner and logs
   in to GitHub Container Registry with the job's own token.
   - **Candidate** (`vX.Y.Z-rc.N`): builds the image from the `Dockerfile` with
     `VERSION` set for `linux/amd64` and `linux/arm64` (`docker buildx build
     --push`, QEMU for the arm64 runtime stage; the build stage runs on the
     runner's own CPU because its output is platform-independent JavaScript)
     and pushes `ghcr.io/<owner>/taxdesk:<version>` as one multi-platform index.
     It checks the tag resolves to the built digest and holds exactly one image
     for each platform. That index digest is what is signed, promoted and
     written to `IMAGE`; Docker on each server pulls the image for its own CPU.
   - **Final** (`vX.Y.Z`): builds nothing. It reads the candidate's digest,
     verifies the candidate's signature (identity
     `release.yml@refs/tags/vX.Y.Z-rc.N`), copies the digest to the `X.Y.Z` tag
     with `docker buildx imagetools create` and checks the tag resolves to the
     same digest. An install therefore runs exactly the bytes vendor staging
     tested.

   Both then sign the digest with `cosign sign --yes` (keyless, GitHub OIDC;
   for a final release this adds a second signature under the final tag) and
   verify it with the exact identity installs check:

   ```text
   --certificate-oidc-issuer https://token.actions.githubusercontent.com
   --certificate-identity https://github.com/<owner>/taxdesk/.github/workflows/release.yml@refs/tags/v<version>
   ```

   It then builds `taxdesk-<version>-bundle.tar.gz` (`deploy/`, `infra/`,
   `CHANGELOG.md`, `VERSION`, and `IMAGE` holding the signed digest) with a
   `.sha256` file, and publishes a GitHub Release with both files and the
   changelog section. A candidate is a GitHub prerelease; a final release is
   marked latest and names the candidate it promoted. A candidate bundle may
   omit `infra/` with a warning; a final release without it fails. The cosign
   version (`v3.1.6`) matches the one `infra/provision.sh` installs.

The image is private. Each install pulls it with its own read-only token
([release runbook](../guides/release.md#per-install-pull-tokens)).

## Proving a failing gate blocks delivery

`pnpm ci:selftest` runs on every CI build and proves these gates reject a
deliberately failing input:

- a synthetic AWS key is detected by the secret scanner;
- a `pull_request` workflow that enters `production` and reads
  `secrets.PRODUCTION_DATABASE_URL` is rejected;
- a workflow that runs `ssh` to an install with an SSH-key secret is rejected;
- a Compose stack that publishes PostgreSQL and runs an unpinned image, with a
  real-looking password in its env example, is rejected;
- an `app` service that would receive the SMTP password and signs in as the
  database owner fails `SERVICE_SECRETS_SCOPED` and `SERVICE_DATABASE_ROLES`
  (TD-015);
- a plaintext database session whose role is a superuser and owns the database
  and its objects fails the database posture check.

For a manual demonstration, open a pull request that intentionally breaks a
type check, lint rule, test, migration checksum, or secret scan. The required
check turns red and the PR cannot merge while branch protection is enabled.

## Local commands

| Command | Purpose |
| --- | --- |
| `pnpm ci:secrets` | Scan tracked files for secrets |
| `pnpm ci:workflows` | Enforce the workflow security policy |
| `pnpm ci:config-posture` | Check the install bundle (Compose, env example, Caddy) |
| `pnpm ci:selftest` | Prove the gates reject failing inputs |
| `pnpm ci:release-tag --tag <tag>` | Validate a release tag and find its changelog notes; a final tag also needs `--tags-at-commit "$(git tag --points-at <commit>)"` |
| `pnpm ci:staging-smoke --url <https://host>` | Smoke-test a running install (below) |
| `pnpm ci:db-posture` | Report a database connection's TLS use and role privileges (`DATABASE_URL`; `--allow-insecure-local` for `sslmode=disable`, e.g. an install's database over an SSH tunnel). Fails for a superuser or a role with `CREATEDB`, `CREATEROLE`, `REPLICATION` or `BYPASSRLS` (`DATABASE_ROLE_LEAST_PRIVILEGE`), the database owner (`DATABASE_ROLE_NOT_OWNER`), and a role that owns any table, schema, function or type (`DATABASE_ROLE_OWNS_NO_OBJECTS`, TD-015). On an install, `taxdesk doctor` runs the same role checks as the app (`APP_DATABASE_ROLE`). |
| `pnpm ci:backup-verify` | Check an export manifest (`--manifest`, optional `--artifact`, `--max-age-hours`) |

The operations commands (`pnpm ops:backup-export`, `ops:backup-decrypt`,
`ops:recovery-snapshot`, `ops:restore-verify`, `ops:sample-import`) are
documented in [`../guides/backup-and-restore.md`](../guides/backup-and-restore.md)
and [`../guides/migration-rehearsal.md`](../guides/migration-rehearsal.md).

File-path options (`--out`, `--in`, `--manifest`, `--artifact`, `--expected`,
and `--changelog`) resolve relative to the directory you run `pnpm` from, even
though the command itself runs inside `packages/platform`.

Every command prints one JSON report as its final stdout line and exits `0` on
success, `1` on a failed gate, and `2` on a usage error.

### Install smoke check

`pnpm ci:staging-smoke` checks a running install through its public URL, where
one origin serves the web app, the API and the staff help:

- `/health`: 200, JSON, `Cache-Control: no-store`, the shared contract, the
  expected environment and release version, the request ID echoed, no secret
  markers;
- `/api/v1/app-info`: the shared contract and environment, no secret markers;
- an unknown `/api/v1/` path: a 404 Problem Details response with the request ID;
- `/` and a client route (`/clients`): the app shell, with the content security
  policy, `X-Frame-Options: DENY`, `nosniff` and a referrer policy, plus HSTS
  over HTTPS;
- `/help/` without a session: a redirect to sign-in, never guide content.

Options: `--url` (or `STAGING_WEB_URL`), `--release <version>` (or
`RELEASE_VERSION`), and `--environment production` to check a firm's install
instead of vendor staging. Plain HTTP is refused except for `localhost`.

## Failure and rollback

- **Failed CI gate.** Fix the cause in the pull request. Do not merge or bypass
  the required check.
- **Failed release run.** Nothing reaches an install: installs only change when
  an operator runs `taxdesk upgrade`. If the image was pushed but a later step
  failed, delete the incomplete GitHub Release (if any), fix forward, and tag a
  new candidate; never move or reuse a tag. A final tag whose candidate image is
  missing or unsigned fails the same way: tag a new candidate on that commit.
- **Failed migration.** The failing migration's transaction rolls back and no
  ledger row is written. Correct it with a new compensating migration; never
  edit an applied migration.
- **Candidate fails on vendor staging.** Do not promote it. Roll vendor staging
  back with `taxdesk rollback`, fix forward, and tag the next `-rc.N`.

See [migrations.md](migrations.md) for the migration-specific recovery path and
[environments.md](environments.md) for the environment and secret matrix.
