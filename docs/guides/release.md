---
title: Release runbook
status: accepted
version: 1.0
owners: [engineering, operations]
last_reviewed: 2026-12-05
related:
  - ../technical/ci.md
  - ../technical/environments.md
  - install-and-upgrade.md
  - new-firm-onboarding.md
  - fleet-inventory-template.md
  - ../adr/0018-self-hosted-distributable-deployment.md
---

# Release runbook

How the vendor ships a TaxDesk release (TD-013): tag a release candidate, prove
it on vendor staging, then tag the final release that firms upgrade to. CI builds
and signs the candidate image; the final release ships that same image, promoted
and signed again, never a rebuild. CI publishes the GitHub Release. **CI never touches an
install**: every install, vendor staging included, is upgraded by an operator on
the server with `taxdesk upgrade`.

```text
main ──► tag vX.Y.Z-rc.N ──► release.yml: gate, image, sign, prerelease
                                    │
                    vendor staging: taxdesk upgrade X.Y.Z-rc.N
                                    │
                    pnpm ci:staging-smoke + UAT checks
                       │ pass                      │ fail
                       ▼                           ▼
          tag vX.Y.Z (same commit)        taxdesk rollback, fix, rc.N+1
                       │
          release.yml: promote rc digest, re-sign, full release
                       │
          each firm: taxdesk upgrade X.Y.Z
```

## Versions and tags

| Tag | Meaning | GitHub Release |
| --- | --- | --- |
| `vX.Y.Z-rc.N` | Release candidate N of X.Y.Z | Prerelease |
| `vX.Y.Z` | Final release, promoted from a candidate that passed vendor staging | Full release, marked latest |

Any other tag shape (`v1.2`, `v1.2.3-beta.1`, leading zeros) fails the release
workflow before anything is built. The image tag is the version without the
`v`: `ghcr.io/<owner>/taxdesk:1.4.0-rc.1`. Tags are never moved, reused or
deleted; a bad candidate is replaced by the next `-rc.N`.

Use semantic versions: a new migration or a changed install setting is at least
a minor version; a change that needs an operator step is called out under its
own heading in the changelog.

## 1. Prepare the release

1. Confirm `main` is green (`Quality gates`, `Clean database migrations`,
   `Secret history scan`).
2. Update [`CHANGELOG.md`](../../CHANGELOG.md): move the finished items from
   `## [Unreleased]` into a new `## [X.Y.Z]` section. A candidate can be tagged
   before this; it then uses the `Unreleased` notes. A final tag without a
   `## [X.Y.Z]` section fails. Note any new install setting, migration or
   operator step.
3. Check the tag and notes locally:

   ```bash
   pnpm ci:release-tag --tag vX.Y.Z-rc.1
   # after the changelog section exists and the candidate is tagged:
   pnpm ci:release-tag --tag vX.Y.Z --tags-at-commit "$(git tag --points-at vX.Y.Z-rc.N)"
   ```

## 2. Tag a release candidate

```bash
git switch main && git pull --ff-only
git tag -a vX.Y.Z-rc.1 -m "TaxDesk X.Y.Z-rc.1"
git push origin vX.Y.Z-rc.1
```

Watch the `Release` workflow. It validates the tag, runs the full CI gate,
builds and pushes the image for both `linux/amd64` and `linux/arm64` servers (one
multi-platform tag; each server pulls its own CPU's image), signs it with cosign (keyless, no secret), checks
the signature the way installs do, and publishes a prerelease with
`taxdesk-X.Y.Z-rc.1-bundle.tar.gz` (`deploy/`, `infra/`, `CHANGELOG.md`,
`VERSION`, and `IMAGE`, the signed digest), its `.sha256` file and the
changelog notes. If it fails, nothing reached an install: fix forward and tag
`-rc.2`.

## 3. Prove it on vendor staging

Vendor staging is an ordinary install on the vendor's own server, at a
hostname on the vendor's domain, set up once with `taxdesk install`
([install-and-upgrade.md](install-and-upgrade.md)) with `ENVIRONMENT=staging`,
its own Turnstile widget for that hostname, and its own Microsoft app
registration redirect URI `https://<staging-host>/settings/storage/callback`.
It holds synthetic data only.

1. On the vendor staging server, as root:

   ```bash
   taxdesk upgrade X.Y.Z-rc.1
   ```

   It refuses an image whose signature does not verify, takes an encrypted
   backup first, runs the migrations as a one-off container and waits for
   `/health`. If the candidate changes files in the bundle (the changelog says
   so), unpack the candidate's bundle first, as the install and upgrade guide
   describes.

2. From a workstation with the repository checked out:

   ```bash
   pnpm ci:staging-smoke --url https://<staging-host> --release X.Y.Z-rc.1
   ```

   Every check must pass: health, app info, Problem Details, request IDs, the
   web app shell and route fallback, security headers, HSTS, and the staff help
   redirecting a signed-out visitor.

3. Run `taxdesk doctor` on the server; it must exit `0`.
4. Run the UAT scenarios the release touches (`docs/training/` UAT data) and
   the sign-in, MFA, document upload and backup checks.
5. Record the result (candidate, date, smoke report, who checked) in the
   release's tracking issue.

If any step fails, do not promote. Run `taxdesk rollback` on vendor staging,
fix forward on `main`, and tag the next candidate.

## 4. Promote to a final release

Tag the **same commit** the passing candidate was built from:

```bash
git tag -a vX.Y.Z -m "TaxDesk X.Y.Z" "$(git rev-list -n 1 vX.Y.Z-rc.N)"
git push origin vX.Y.Z
```

The workflow does **not** rebuild the image. It:

1. finds the `vX.Y.Z-rc.N` tags that point at the final tag's commit and picks
   the highest `N` (none fails the release with "No vX.Y.Z-rc.N tag points at
   this commit");
2. reads that candidate's digest from `ghcr.io/<owner>/taxdesk:X.Y.Z-rc.N` and
   verifies its cosign signature against the candidate's identity
   (`release.yml@refs/tags/vX.Y.Z-rc.N`);
3. copies the digest to the `X.Y.Z` tag with `docker buildx imagetools create`
   and checks the tag points at the same digest;
4. signs the digest again, so it carries the final identity
   `https://github.com/<owner>/taxdesk/.github/workflows/release.yml@refs/tags/vX.Y.Z`
   that `taxdesk upgrade X.Y.Z` verifies, and checks that signature;
5. publishes the full release with the bundle and the changelog notes, which
   name the promoted candidate.

Tag the commit of the candidate that passed. If a later candidate on the same
commit exists, it is the one promoted. If the candidate's image or signature is
missing (its release run failed), the final release fails: tag a new candidate.
Then upgrade vendor staging to `X.Y.Z` too and re-run the
smoke check with `--release X.Y.Z`, so staging matches what firms receive.

## 5. Firms upgrade

Tell each firm's operator (from the [fleet inventory](fleet-inventory-template.md))
that `X.Y.Z` is available, with the changelog section. The operator runs
`taxdesk upgrade X.Y.Z` on the firm's server at a quiet time and may verify with
`pnpm ci:staging-smoke --url https://<firm-host> --release X.Y.Z --environment production`.
`taxdesk rollback` restores the pre-upgrade backup and image if needed. Record the
version and date in the fleet inventory.

## Per-install pull tokens

The image is private in GitHub Container Registry. Each install pulls it with
its own read-only credential, so one firm's server can be cut off without
touching the others:

1. Create a dedicated GitHub account for the install (for example
   `taxdesk-pull-<firm>`), with two-factor authentication on.
2. In the `taxdesk` package settings, under **Manage access**, give that account
   **Read** access to the package only. Do not add it to the repository or the
   organization.
3. Signed in as that account, create a classic personal access token with
   **only** the `read:packages` scope and an expiry date. Fine-grained tokens
   cannot read GitHub Container Registry packages.
4. Enter the account name and token when `taxdesk install` asks for the image
   pull token. They are stored only in the install's root-only env file and
   never printed.
5. Record the account and token expiry in the fleet inventory (never the token).
6. To rotate: create a new token, put it in the install's env file as root
   (`TAXDESK_REGISTRY_TOKEN`), then revoke the old token. To cut an install off: remove the
   account's package access.

No pull token, server address, SSH key or database credential is ever stored in
GitHub: release signing uses the workflow's own OIDC identity, and pushing uses
the job's own token.

## Verifying a release by hand

```bash
cosign verify \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity 'https://github.com/<owner>/taxdesk/.github/workflows/release.yml@refs/tags/vX.Y.Z' \
  ghcr.io/<owner>/taxdesk:X.Y.Z

sha256sum -c taxdesk-X.Y.Z-bundle.tar.gz.sha256
```

## Retiring the old Cloudflare staging

The Cloudflare code, configuration and workflows were removed in TD-014. The
live Cloudflare staging Worker (`taxdesk-api-staging`), the Pages project
(`taxdesk-web-staging`), the staging database connection configuration and the R2 backup
objects still exist in the Cloudflare account until an operator deletes them.
Delete them in the Cloudflare dashboard only after vendor staging passes
`ci:staging-smoke` on a release candidate and the UAT testers have the new URL.
Also delete the old GitHub `staging` environment secrets (`STAGING_DATABASE_URL`,
`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `BACKUP_R2_API_TOKEN`,
`STAGING_BACKUP_DATABASE_URL`, `BACKUP_ENCRYPTION_KEY`,
`PLATFORM_POSTURE_EVIDENCE_JSON`): no workflow reads them any more.
