---
title: Spike evidence
status: accepted
version: 1.0
owners: [engineering]
last_reviewed: 2026-11-04
---

# Spike evidence

This directory holds machine-generated evidence records that back a sprint review
claim. Files here are produced by a harness, not written by hand.

| File | Produced by | Story |
| --- | --- | --- |
| `td-005-onedrive-spike-report.json` | `pnpm spike:onedrive` (see [`docs/guides/onedrive-spike.md`](../../guides/onedrive-spike.md)) | TD-005 |
| `td-009-install-stack.md` | Commands and trimmed output of a local image build and Compose stack run | TD-008, TD-009 |
| `td-010-012-operator-cli.md` | Local install, doctor, backup to an object-locked MinIO target, upgrade, failing-migration rollback and restore drill with the `taxdesk` CLI | TD-010, TD-011, TD-012 |
| `td-013-td-014-release-pipeline.md` | Release tag checks, bundle build, and `ci:staging-smoke` against a local install stack | TD-013, TD-014 |

## Current records

| Record | Outcome | Recorded |
| --- | --- | --- |
| `td-005-onedrive-spike-report.json` | `passed` — all six required scenarios, blocking decision cleared | 2026-10-31T19:44:43Z |

The TD-005 run that preceded this one failed and was deliberately not committed;
its findings and measurements are captured in
[`docs/product/sprint-1-review-notes.md`](../sprint-1-review-notes.md). A committed
evidence file always represents the current claim for its story.

## Rules

- Evidence files are committed so a reviewer can audit the claim without
  re-running the harness.
- Every record is validated against a strict shared Zod contract before it is
  written. The contract rejects unknown fields and any value that looks like a
  provider token, authorization code, or secret, so an evidence file is safe to
  commit.
- Evidence must never contain real client data, document contents, unmasked
  CNIC/NTN values, or provider tokens. The TD-005 harness uses synthetic,
  non-confidential test files generated from a seed.
- If a record is missing, the corresponding story outcome is `incomplete` and
  must be treated as blocking, never as a pass.

The TD-005 report contract is `OnedriveSpikeReportSchema` in
[`packages/shared/src/onedrive-spike.ts`](../../../packages/shared/src/onedrive-spike.ts).

TD-006 recovery evidence (the `PLATFORM_POSTURE_EVIDENCE_JSON` staging record
and the daily posture workflow) was retired with the Cloudflare hosting in
TD-014 (ADR 0018/0019). Each install now checks its own backups and health with
`taxdesk doctor` and its alerts; see
[`../guides/backup-and-restore.md`](../guides/backup-and-restore.md).

## Epic 7 recovery tooling dry run (not TD-708 evidence)

On 2026-11-14 the backup and restore tooling was run end to end on a developer
workstation against the disposable `_test` database (synthetic data only):
`ops:recovery-snapshot` on the source, `ops:backup-export` (encrypted archive and
manifest, schema head `0010_data_import.sql`), `ci:backup-verify` with the
artifact digest, `ops:backup-decrypt`, `pg_restore` into a new disposable
database, and `ops:restore-verify --expected`. Schema checksums, record counts
for 16 tables, money totals, case status, and invoice balances matched the
source. `ADMINISTRATOR_SIGN_IN_POSSIBLE` failed as expected, because the test
fixture's administrator has no MFA enrollment, which shows the check rejects a
copy nobody could sign in to.

This proves the tooling, not the staging restore path or the four-hour RTO.
TD-708 evidence is the completed form in
[`../../guides/backup-and-restore.md`](../../guides/backup-and-restore.md) from an
isolated staging-derived restore, and is not recorded yet.

