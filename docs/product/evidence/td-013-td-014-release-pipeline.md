---
title: TD-013 and TD-014 local evidence (release pipeline, Cloudflare removal)
status: accepted
version: 1.0
owners: [engineering]
last_reviewed: 2026-12-05
related:
  - ../prd/epic-00-foundation-and-platform.md
  - ../../technical/ci.md
  - ../../guides/release.md
---

# TD-013 and TD-014 local evidence

Recorded 2026-12-05 on a developer Mac (Docker Desktop) from the working tree that adds
`.github/workflows/release.yml` and removes the Cloudflare code. Keys were the synthetic
TD-009 test keys; no client data was used. Output is trimmed; nothing is edited.

This is local evidence only. The release workflow has not run on GitHub, and vendor
staging does not exist yet: both remain external steps (see the PRD criteria).

## 1. Gates

```text
$ pnpm ci:workflows
{"check":"workflow-policy","ok":true,"workflows":["ci.yml","release.yml"],"violations":[]}
$ pnpm ci:config-posture        # 12 checks, all passed
{"check":"config-posture","ok":true,…,"failed":[]}
$ pnpm ci:selftest
{"check":"gate-selftest","ok":true,"cases":[…"SERVER_ACCESS_WORKFLOW_REJECTED","rejected":true},
 {"id":"UNSAFE_INSTALL_STACK_REJECTED","rejected":true},…],"failed":[]}
$ pnpm ci:release-tag --tag v0.1.0-rc.1
{"check":"release-tag","ok":true,…,"version":"0.1.0-rc.1","prerelease":true}
$ pnpm ci:release-tag --tag v0.1.0
{"check":"release-tag","ok":false,…,"failed":["CHANGELOG_NOTES"],"version":"0.1.0","prerelease":false}
$ pnpm ci:release-tag --tag v0.1
{"check":"release-tag","ok":false,…,"failed":["TAG_SHAPE"]}
```

The unit suites (`workflow-policy.test.ts`, `config-posture.test.ts`, `release.test.ts`,
`staging-smoke.test.ts`, `cli.test.ts`) hold a failing fixture for every rule.

## 2. Release bundle step

The `Build the install bundle` step of `release.yml`, run in `ubuntu:24.04` with
`VERSION=0.1.0-rc.1`, before `infra/` existed:

```text
PRERELEASE=true  -> ::warning::infra/ does not exist yet; this candidate bundle has no provisioning files.
                    taxdesk-0.1.0-rc.1-bundle.tar.gz + .sha256 written
PRERELEASE=false -> ::error::A final release bundle needs infra/.   (exit 1)

$ tar -tzvf taxdesk-0.1.0-rc.1-bundle.tar.gz
drwxr-xr-x 0/0 taxdesk-0.1.0-rc.1/
… taxdesk-0.1.0-rc.1/deploy/caddy/{Caddyfile,cloudflare-ips.caddy,edge/*.caddy}
… taxdesk-0.1.0-rc.1/deploy/{compose.yml,taxdesk.env.example}
… taxdesk-0.1.0-rc.1/{CHANGELOG.md,VERSION,IMAGE}
```

`shellcheck` (koalaman/shellcheck:stable) on the publish job's steps reported only
informational notes (single-quoted backticks in Markdown text, an env variable set by the
job).

## 3. `ci:staging-smoke` against a self-hosted stack

Image built from the working tree with `docker build --build-arg VERSION=0.1.0-rc.1`
(runs as `node`, label `org.opencontainers.image.version=0.1.0-rc.1`). Compose project
`taxdesk-td013` from a copy of `deploy/` with `ENVIRONMENT=staging`,
`TAXDESK_DOMAIN=localhost` (Caddy internal CA) and Caddy published on `127.0.0.1:8543`.
Node trusted Caddy's local root with `NODE_EXTRA_CA_CERTS`.

```text
$ pnpm ci:staging-smoke --url https://localhost:8543 --release 0.1.0-rc.1
ok=true failed=[] releaseVersion=0.1.0-rc.1
BASE_URL_HTTPS HEALTH_STATUS HEALTH_CONTENT_TYPE HEALTH_CACHE_CONTROL HEALTH_CONTRACT
HEALTH_ENVIRONMENT REQUEST_ID_ECHO RELEASE_VERSION HEALTH_SECRET_FREE APP_INFO_STATUS
APP_INFO_CONTRACT APP_INFO_SECRET_FREE PROBLEM_DETAILS_STATUS PROBLEM_DETAILS_CONTENT_TYPE
PROBLEM_DETAILS_CONTRACT WEB_SHELL WEB_SECURITY_HEADERS WEB_HSTS WEB_ROUTE_FALLBACK
HELP_REQUIRES_SESSION                                  (20/20 passed)

$ pnpm ci:staging-smoke --url https://localhost:8543 --release 0.1.0-rc.2
ok=false failed=['RELEASE_VERSION']
$ pnpm ci:staging-smoke --url https://localhost:8543 --environment production
ok=false failed=['HEALTH_ENVIRONMENT', 'APP_INFO_CONTRACT']
$ docker compose -p taxdesk-td013 … down -v
```
