---
title: "Epic 10: Recurring Sales Tax Returns"
status: approved
version: 0.1
owners: [product, engineering]
last_reviewed: 2026-12-04
related:
  - ../roadmap.md
  - ../../technical/data-model.md
  - ../definition-of-done.md
  - ../../adr/0016-monthly-tax-periods-and-recurring-cases.md
  - ./epic-02-client-management.md
  - ./epic-03-tax-case-workflow.md
  - ./epic-07-migration-security-and-recovery.md
---

# Epic 10: Recurring Sales Tax Returns

## Scope

Sales tax returns are filed monthly, but a case records only a tax year. This epic
adds a tax period (a month) to cases for monthly services and records whether each
client is registered for GST and for PST. For registered clients, it opens the
monthly return case automatically each month.

- A client registered for **GST** (the "Sales Tax" category) gets a
  **Sales Tax - STR Original** case each month.
- A client registered for **PST** (the "Sales Tax on Services" category) gets a
  **Sales Tax on Services - PSTR** case each month.

A case opened at the start of a month covers the previous month. For example, the
case opened on 1 December 2026 is for the November 2026 return and is due on
18 December 2026.

**Out of scope:** STRN and PRA registration numbers, automatic invoicing of monthly
cases, opening cases for months before the current period, notifications or email,
FBR or PRA integration, and quarterly or other non-monthly periods.

## Dependencies

- Prior epics: Epic 2 (clients), Epic 3 (services, categories, cases; TD-311),
  Epic 5 (invoice lines), Epic 6 (operations screen), Epic 7 (import templates).
- Required technical decision: ADR 0016, accepted by the Product Owner on 2026-12-04.
- Numbering: migration `0018`, ADR `0016`, stories TD-1001–TD-1010.
- No environment holds recorded data yet, so there are no legacy cases to keep.
  The period rule is strict from the start. Migrations stay forward-only: `0018`
  changes the schema and seeded services; `0006`, `0014`, and `0016` are not edited.

## Decisions carried into the stories

| Topic | Decision |
| --- | --- |
| Period model | A service has a filing frequency, `annual` or `monthly`. A case has a `tax_period` (first day of the month). It is required exactly when the service is monthly and must be empty otherwise |
| Tax year of a monthly case | Derived from the period using the July–June tax year (Nov 2026 → TY2027); not editable |
| Period covered | The automatic case opened in month M covers month M−1 |
| Due date | Monthly services have a "monthly due day" (default 18). The due date is that day of the month after the period |
| Monthly services | STR Original and PSTR: `monthly`, a duplicate period is blocked. STR Revised: `monthly`, a duplicate period warns. All other services: `annual` |
| Flag-to-service mapping | A firm setting, seeded GST → STR Original and PST → PSTR, editable by an administrator |
| Schedule | A daily cron shortly after midnight `Asia/Karachi`, catching up on the current period only |
| First automatic case | For the month in which the flag was ticked, opened on the next 1st |
| Assignment and fee | Primary consultant is the client's assigned manager, if any; no reviewer; service default fee snapshot; no invoice |
| Attribution | `created_by` empty, system audit actor, "Opened automatically" marker |

## Unscheduled backlog — 32 points

The Product Owner approved this PRD and ADR 0016 on 2026-12-04. Stories are
unscheduled. TD-1001 comes first; TD-1010 comes last.

### TD-1001 — Contracts and schema — 5 points

**User story:** As the firm, I want one data foundation for monthly periods and
sales tax registration so that every later story shares one set of rules.

- [x] Add Zod contracts and DTOs in `packages/shared` for filing frequency, monthly
      due day, tax period (`YYYY-MM` on the wire), client GST/PST flags, the
      registration-to-service mapping, and monthly job runs.
- [x] Add a pure, shared helper that derives the tax year from a period (July–June),
      the period covered by an opening date, and the due date from a period and due
      day (1–28, so it exists in every month). Unit tests
      cover every month boundary and the June/July rollover.
- [x] Migration `0018` adds `service_types.filing_frequency` (default `annual`) and
      `service_types.monthly_due_day` (1–28, required when monthly), and
      `tax_cases.tax_period` (a date on the first of a month), with a trigger
      that requires the period exactly when the case's service is monthly and keeps
      `tax_year` consistent with it.
- [x] Migration `0018` adds a partial unique index on
      `(client_id, service_type_id, tax_period)` for active cases of services whose
      duplicate policy is `block`, so a race cannot open a blocked duplicate.
- [x] Migration `0018` sets STR Original, STR Revised, and PSTR (seeded IDs from
      `0016`) to `monthly` with due day 18. STR Original and PSTR become `block`;
      STR Revised stays `warn`.
- [x] Migration `0018` adds `clients.registered_for_gst` and
      `clients.registered_for_pst` (default false) with the date each was last
      turned on, the mapping settings, and an append-only job-run table. The
      manifest records its checksum.
- [x] Migration tests run against a clean database.

### TD-1002 — Service filing frequency and due day — 3 points

**User story:** As an administrator, I want to mark a service as monthly and set its
due day so that monthly returns get the right periods and deadlines.

- [x] The service form shows filing frequency and, for monthly services, the
      monthly due day. Saving needs `services.manage` and `If-Match`, and is
      audited.
- [x] Changing the frequency is refused while the service has active cases, with a
      Problem Details error that says why.
- [x] A changed due day applies only to cases opened afterwards. Existing cases keep
      their due date.

### TD-1003 — Periods on manual case opening and the cases page — 5 points

**User story:** As staff, I want to choose the month when I open a monthly case and
see it on the cases page so that each return is tracked by its period.

- [x] Opening a case for a monthly service requires a month. The tax year is shown,
      derived, and not editable. Annual services work as before.
- [x] The duplicate check uses client, service, and period for monthly services, and
      client, service, and tax year for annual ones. A blocked duplicate returns a
      Problem Details error that names the existing case.
- [x] The cases list shows a Period column ("Nov 2026") and has a period filter
      next to the tax-year filter. Case detail shows the period.
- [x] Automatically opened cases show an "Opened automatically" marker.
- [x] Loading, empty, error, and conflict states, with axe tests.

### TD-1004 — Client sales tax registration — 3 points

**User story:** As staff, I want to record whether a client is registered for GST
and PST so that their monthly returns are opened for me.

- [x] The client create and edit form has a "Sales tax registration" section with
      "Registered for GST" and "Registered for PST" checkboxes. Editing needs
      `clients.manage` and `If-Match`, and is audited with old and new values.
- [x] Client detail shows "GST" and "PST" badges. The client list filters by each.
- [x] Turning a flag on records the date. Turning it off stops future automatic
      cases and leaves existing cases unchanged.

### TD-1005 — Registration-to-service mapping — 2 points

**User story:** As an administrator, I want to choose which service each
registration opens so that renaming a service does not break the monthly job.

- [x] Firm settings show the service that GST and PST each open, seeded with STR
      Original and PSTR. Only active monthly services can be chosen.
- [x] Changing the mapping needs `firm.settings.manage` (administrator) and
      `If-Match`, is audited, and applies only from the next run.
- [x] If a mapped service is later archived, settings show a warning and the job
      skips that registration (TD-1006).

### TD-1006 — Monthly case job — 5 points

**User story:** As the firm, I want monthly return cases opened automatically so
that no registered client's return is missed.

- [x] A Cloudflare cron trigger calls the Worker's scheduled handler daily, shortly
      after midnight `Asia/Karachi`. The handler and the "run now" action (TD-1007)
      share one domain service.
- [x] For the current period (the previous month), the job opens one case per
      active client, per flag that is on, for the mapped service. It covers only
      clients whose flag was turned on before the period's opening date (the 1st of
      the month after the period).
- [x] It skips a client when an active case for that client, service, and period
      already exists, however it was opened. Re-running it never creates a
      duplicate, including under concurrent runs.
- [x] Each case uses the service's latest published workflow, default fee snapshot,
      and the period's due date. Its primary consultant is the client's assigned
      manager if there is one. It has no reviewer, and no invoice is raised.
- [x] Each case gets an initial status history entry and a `case.opened` audit event
      with no user actor and metadata marking the system job and its run ID.
- [x] Archived clients and archived mapped services are skipped, and each skip is
      counted with a reason. One client's failure does not stop the rest.
- [x] Logs contain counts and IDs only, never client names or identifiers.

### TD-1007 — Job runs, run now, and health — 3 points

**User story:** As an administrator, I want to see whether the monthly job ran and
to run it myself so that I can recover from an outage.

- [x] Each run records start, end, trigger (`schedule` or `manual`), period, and
      created, skipped, and failed counts with reasons.
- [x] The operations screen shows the latest runs. It warns when no run has
      succeeded in the last 48 hours.
- [x] A "Run now" action needs `firm.settings.manage`, a request ID, and an
      `Idempotency-Key`, and is audited. It uses the same code path and the same
      duplicate protection as the schedule.

### TD-1008 — Import formats — 3 points

**User story:** As an administrator, I want imports to carry registration flags and
periods so that migrated data starts the monthly job correctly.

- [x] The client import template gains optional `registered_for_gst` and
      `registered_for_pst` columns.
- [x] The case import template gains a `tax_period` column (`YYYY-MM`), required for
      monthly services and refused for annual ones. The tax year is derived from it.
- [x] Template versions are bumped. Dry run reports period and flag errors per row,
      and commit stays idempotent.

### TD-1009 — Period on invoice lines — 1 point

**User story:** As billing staff, I want the default invoice line for a monthly case
to show its period so that the client sees which return they pay for.

- [x] The default line for a monthly case reads "<service name> — Nov 2026". Annual
      cases keep the tax-year wording.
- [x] Finalized invoices are unchanged.

### TD-1010 — Help, training, and UAT — 2 points

**User story:** As staff, I want the guide to match the screens so that I can learn
the monthly workflow without asking.

- [x] Update the training guide for client registration flags, monthly services,
      periods, the cases page, firm settings, the job and "Run now", and import
      templates.
- [x] Update help topics in `packages/web/src/help.ts` and UAT scenarios in
      `assets/uat-data.js`. Rebuild the search index with
      `node docs/training/tools/build-search-index.mjs`.
- [x] Update the operations runbook with how to check runs and recover after an
      outage.

## Analytics and audit events

- `client.updated` — including old and new GST and PST flags.
- `service.updated` — including filing frequency and monthly due day.
- `firm.settings.updated` — including the old and new mapping.
- `case.opened` — with `source: "monthly_job"` and the run ID for automatic cases.
- `sales_tax_job.run_started`, `.run_completed`, `.run_failed` — trigger, period,
  and counts.
- `sales_tax_job.run_requested` — for "Run now", with the requesting user.

## Implementation notes

| Area | Expected change |
| --- | --- |
| Shared contracts | Period helpers, frequency, flags, mapping, job-run DTOs, error codes |
| Domain service | `packages/api/src/domain/cases/` period and duplicate rules; a monthly-returns service shared by the scheduled handler and the route |
| Persistence | Migration `0018`: service columns, case period and trigger, partial unique index, client flags, mapping settings, job-run table, seeded service updates |
| API | Worker `scheduled` handler and `[triggers] crons` in `wrangler.toml`; `/api/v1` routes for mapping, job runs, and run now, with Problem Details, cursor pagination, `If-Match`, and idempotency |
| Web | Client form and list, service form, case open/list/detail, firm settings, operations screen |
| Tests | Period helper units; route, role-matrix, and web/axe suites; PostgreSQL suites for the period trigger, unique index, and concurrent job runs; import dry run and commit |

### As delivered (2026-12-04)

- **Duplicate guard in the database.** The partial unique index
  `tax_cases_automatic_period_key` covers cases the job opens
  (`opened_automatically`), which makes repeated and concurrent runs safe. The
  `block` policy for manual opening is enforced by the case service under the
  existing per-client lock, as for annual services.
- **The job skips any existing case for the period**, including a closed or
  archived one, so it never reopens a return staff closed or archived on purpose.
- **Frequency lock.** The frequency is refused once the service has any case, not
  only an active one (`SERVICE_FREQUENCY_LOCKED`, with a database trigger behind it).
- **Mapping storage.** The registration-to-service mapping lives in its own
  singleton table, `sales_tax_settings`, with its own `If-Match` version, not in
  firm settings.
- **Run history and health** are shown on the Firm settings page (the "Monthly
  sales tax returns" card), which is where administrators manage the mapping. The
  card lists the latest 10 runs; the list is bounded, so it has no cursor.
- **Audit names.** Automatic cases write `case.created` (the existing case audit
  action) with `source: "monthly_job"` and `runId`. Mapping changes write
  `sales_tax.mapping_updated`. Runs write `sales_tax_job.run_requested` (Run now),
  `.run_completed`, and `.run_failed`. There is no `run_started` event: a run is
  recorded once, when it finishes. Service changes use `service_type.updated`.
- **Skips.** "Case already exists" is counted but not listed per client, because it
  is the normal outcome on every day after the 1st. Archived clients, unset or
  archived services, and failures are listed with a reason.
- **Import templates.** `clients.v2` and `cases.v2` replace `clients.v1` and
  `cases.v1` in the contracts and the published CSV files. The database still
  accepts the v1 IDs on stored batches. No environment has imported data yet.

## Exit criteria

- Every story's acceptance criteria are checked against the current codebase with
  `/verify-epic`.
- Migration `0018` passes against a clean database and the manifest check.
- Staging demonstration of flagging a client, a scheduled run, "Run now", a blocked
  duplicate, and the cases-page period filter, with no real client data.
- Training guide, in-app help, and UAT data match the shipped screens.
