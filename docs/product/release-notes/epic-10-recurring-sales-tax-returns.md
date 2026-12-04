---
title: "Release note: Epic 10 recurring sales tax returns"
status: accepted
version: 1.0
owners: [product, engineering]
last_reviewed: 2026-12-04
related:
  - ../prd/epic-10-recurring-sales-tax-returns.md
  - ../../adr/0016-monthly-tax-periods-and-recurring-cases.md
  - ../../technical/data-model.md
---

# Release note: Epic 10 recurring sales tax returns (TD-1001–TD-1010)

Accepted by the Product Owner on 2026-12-04, after `/verify-epic` found all 10
stories met. Waived: observing a scheduled cron run on the 1st of a month; Run now
exercises the same job. Confirm the first scheduled run on 1 January 2027 on the
Firm settings page.

## What users can do

- **Register clients for sales tax.** The client form has a "Sales tax registration"
  section with **Registered for GST** and **Registered for PST**. Registered clients
  show GST and PST badges, and the client list has a **Sales tax** filter.
- **Monthly return cases open themselves.** Every day at 00:05 (Asia/Karachi) the
  job opens the case for the month just ended: STR Original for GST clients and PSTR
  for PST clients. The first case is for the month the box was ticked. Cases go to
  the client's assigned manager, have no reviewer, are due on the 18th of the next
  month, and are marked **Opened automatically**. No invoice is raised. A month is
  never opened twice, even if the job runs again or twice at once.
- **Monthly services and months on cases.** A service can be **Monthly** with a due
  day (1–28). STR Original, STR Revised, and PSTR are monthly with due day 18.
  Opening a monthly case asks for the **Tax period (month)**, shows the derived tax
  year (July–June: November 2026 is tax year 2027), and pre-fills the due date. The
  cases list has a Period column and a month filter; STR Original and PSTR refuse a
  second case for the same month, STR Revised warns.
- **Firm settings → Monthly sales tax returns.** Choose which service each
  registration opens, see the last 10 runs, and press **Run now**. A warning appears
  when no run has succeeded in 48 hours.
- **Invoices.** The default line for a monthly case reads
  "Sales Tax - STR Original — Nov 2026".
- **Imports.** `clients.v2` adds `registered_for_gst` and `registered_for_pst`;
  `cases.v2` adds `tax_period` (`YYYY-MM`), required for monthly services.

## Roles

| Action | Permission | Roles |
| --- | --- | --- |
| Tick GST/PST on a client | `clients.manage` | Administrator, Manager |
| Set a service's frequency and due day | `services.manage` | Administrator, Manager |
| See the mapping and runs | `firm.settings.read` | Everyone |
| Change the mapping, Run now | `firm.settings.manage` | Administrator |

## Operations

- Migration `0018` (forward-only, checksum in the manifest) adds the columns,
  triggers, indexes, the `sales_tax_settings` and `sales_tax_job_runs` tables, and
  sets the three seeded sales tax services to monthly.
- The API Worker has its first cron trigger (`5 19 * * *` UTC), declared in
  `packages/api/wrangler.toml` for every environment; `wrangler deploy` registers it.
- No new secrets or environment variables.
- Logs and run details carry IDs, codes, and counts only.

## Breaking changes

- Import template IDs are now `clients.v2` and `cases.v2`; the v1 IDs and CSV files
  are gone. No environment had imported data. `cases.v2` adds a column after
  `tax_year`, and `clients.v2` adds two at the end.
- `CaseCreateRequest.taxYear` is optional: monthly services send `taxPeriod`
  instead. Case, case list, client, service, and billable-case DTOs gained fields.

## Known limits

- The job never back-fills months before the current one; staff open them by hand.
- Revised returns (STR Revised) are never opened automatically.
- Training: `docs/training/staff/clients.html#sales-tax`, `cases.html#monthly`,
  `services-workflows.html`, `administration.html#sales-tax-job`; UAT scenarios
  under Epic 10.
