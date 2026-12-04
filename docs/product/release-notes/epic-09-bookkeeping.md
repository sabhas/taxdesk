---
title: "Release note: Epic 9 basic bookkeeping"
status: draft
version: 1.0
owners: [product, engineering]
last_reviewed: 2026-12-04
related:
  - ../prd/epic-09-bookkeeping.md
  - ../../adr/0015-basic-bookkeeping.md
  - ../../technical/data-model.md
---

# Release note: Epic 9 basic bookkeeping (TD-901–TD-910)

Draft until the real-browser accessibility pass and Sprint Review. The Product Owner approved the PRD and ADR 0015 on 2026-12-04.

## What users can do

- **Books** (new menu item): record the firm's expenses and other income as drafts,
  then post them. Posted entries cannot be edited or deleted. A mistake is fixed with
  one linked reversal (a reason is required).
- **Receipts:** attach PDF, JPEG, or PNG receipts to an entry, including a posted one.
  They are stored in the firm's OneDrive and downloads are audited.
- **Categories:** a starter list that staff can add to, rename, and archive.
- **Reports:** profit and loss, a monthly summary, and unbilled reimbursable costs for
  a month, quarter, fiscal year, or custom range, each with a CSV export. Cash basis:
  client invoice payments count when received.
- **Fiscal year and period lock:** an administrator sets the fiscal-year start month
  and can lock the books through a date so earlier entries cannot be posted or reversed.

## Roles

| Role | See Books | Draft, post, categories, receipts | Reverse | Period lock |
| --- | --- | --- | --- | --- |
| Administrator | yes | yes | yes | yes |
| Manager | yes | no | yes | no |
| Billing | yes | yes | no | no |
| Consultant, Read-only | no | no | no | no |

## Operations

- Migration `0017` (forward-only, with a checksum in the manifest) adds the tables,
  triggers, starter categories, and the three permissions.
- No new secrets or environment variables.
- Receipt upload needs document storage connected.

## Known limits

- Single entry, no bank reconciliation, balances, or tax split.
- Adding reimbursable costs to an invoice is not included; the unbilled list is.
- Training: `docs/training/staff/bookkeeping.html`; UAT scenarios under Epic 9.
