---
title: "ADR 0016: Monthly tax periods and recurring cases"
status: accepted
version: 0.1
owners: [product, engineering]
last_reviewed: 2026-12-04
related:
  - ../product/prd/epic-10-recurring-sales-tax-returns.md
  - ./0005-case-workflow-integrity-and-authorization.md
  - ./0008-dashboard-reports-and-firm-settings.md
  - ./0009-data-import-and-independent-backups.md
  - ./0013-service-categories-and-service-owned-workflows.md
---

# ADR 0016: Monthly tax periods and recurring cases

Status is `accepted`: the Product Owner approved Epic 10 and this ADR on 2026-12-04.

## Context

A case records only a tax year (ADR 0005). Sales tax returns (STR) and sales tax on
services returns (PSTR) are filed every month, so a tax year cannot tell one month's
return from another. The duplicate check on client, service, and tax year would also
flag every month after the first as a duplicate.

The firm also wants these monthly cases opened without staff action for clients
registered for GST or PST. The Worker has no scheduled work today.

No environment holds recorded data yet, so there are no existing cases to preserve.

## Decisions

1. **Frequency belongs to the service.** `service_types.filing_frequency` is
   `annual` or `monthly`. Monthly services also have a `monthly_due_day` (1–28,
   default 18). The frequency cannot change while the service has active cases.
2. **A monthly case has a period.** `tax_cases.tax_period` is a date on the first
   of a month. A trigger requires it exactly when the case's service is monthly.
   There is no legacy exception because no data exists.
3. **Tax year is derived for monthly cases.** It is the July–June tax year that
   contains the period (November 2026 is TY2027). Existing tax-year filters,
   reports, and invoices keep working without knowing about periods.
4. **One rule for periods and due dates.** A pure shared helper computes the
   period covered by an opening date (the previous month), the tax year, and the
   due date (the due day of the month after the period).
   The API, web, import, and job all use it.
5. **Duplicate policy uses the period.** For monthly services, duplicates are
   matched on client, service, and period. Each service keeps its own `warn` or
   `block` policy. STR Original and PSTR block, and a partial unique index enforces
   it in the database. STR Revised warns because a period can be revised more than
   once.
6. **Registration is a client fact; the service is a firm setting.** Clients carry
   `registered_for_gst` and `registered_for_pst` and the date each was last turned
   on. Which service each flag opens is an administrator setting, seeded with STR
   Original and PSTR by their migration `0016` IDs, so renaming a service does not
   break the job.
7. **A daily, idempotent scheduled job.** A Cloudflare cron trigger runs the job
   daily, shortly after midnight `Asia/Karachi`. It opens any missing case for the
   current period only and never back-fills older months. Running daily rather than
   only on the 1st means a failed run is repaired the next day. The unique index
   plus a skip-if-exists check make repeated or concurrent runs safe.
8. **The first case is for the month the flag was turned on.** A client is included
   only when the flag was turned on before the period's opening date. Staff open
   earlier months by hand.
9. **System-opened cases are attributed to the job.** `created_by` and the audit
   actor are empty. Audit metadata names the job and run ID, and the UI shows
   "Opened automatically". The client's assigned manager becomes the primary
   consultant. No reviewer is set and no invoice is raised.
10. **Runs are recorded and recoverable.** An append-only job-run table records
    each run's trigger, period, and counts. The operations screen warns when no run
    has succeeded in 48 hours. An administrator can run the job on demand through
    the same domain service with an `Idempotency-Key`.

## Implementation notes (2026-12-04)

These notes record how the decisions above were built. The decisions are unchanged.

- Decision 5: the database index covers the job's own cases
  (`tax_cases_automatic_period_key` on client, service, and period where
  `opened_automatically`). Manual `block` duplicates are refused by the case
  service under the per-client lock, as annual services already were.
- Decision 1: the frequency is refused once the service has any case, which is
  stricter than "active cases" and keeps every period consistent.
- Decision 6: the mapping is stored in a singleton table, `sales_tax_settings`,
  with its own version for `If-Match`.
- Decision 7: the job skips a client when any case for that client, service, and
  period exists, closed or archived included. Archived clients are skipped and
  listed in the run.
- Decision 9: the audit event is the existing `case.created`, with
  `source: "monthly_job"` and the run ID in its metadata.
- Decision 10: the "operations screen" is the Monthly sales tax returns card on
  the Firm settings page. A run is recorded once, when it finishes.

## Consequences

- Cases now answer "which month" for monthly returns. Annual services are
  unchanged.
- The Worker gains its first scheduled handler. Staging and production need the
  cron trigger deployed, and operators need to watch job runs.
- Every case writer (manual open, import, job) must use the shared period helper,
  or the database trigger rejects the row.
- Registration numbers (STRN, PRA) are not stored. Adding them later needs the
  protected identifier handling of ADR 0004.
- Quarterly or other periods would need a new frequency value and a new ADR.
- Migration `0018` is forward-only and does not edit `0006`, `0014`, or `0016`.
