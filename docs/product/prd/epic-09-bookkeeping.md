---
title: "Epic 9: Basic Bookkeeping"
status: in_progress
version: 0.1
owners: [product, engineering]
last_reviewed: 2026-12-04
related:
  - ../roadmap.md
  - ../../technical/data-model.md
  - ../definition-of-done.md
  - ../../adr/0015-basic-bookkeeping.md
  - ./epic-05-billing-and-payments.md
  - ./epic-04-document-storage.md
---

# Epic 9: Basic Bookkeeping

## Scope

Let the firm keep its own simple books: record expenses and other income, classify
them with a flat category list, attach receipts, and report income, expenses, and
net result for a period on a cash basis. Income from client invoices comes from the
existing payments, so it is never entered twice.

This is the firm's own bookkeeping. It is not a client bookkeeping service; a firm
that sells one can already configure it as a case-based service in the catalog.

**Out of scope:** a double-entry general ledger, cash or bank account balances, bank
feeds and reconciliation, payroll, input-tax or withholding-tax splits, tax return
preparation for the firm, FBR integration, multi-currency, importing historical
expenses, maker-checker approval, and automatically adding reimbursable expenses to
invoices. `docs/taxdesk-implementation-plan.md` listed "advanced accounting or
general-ledger functionality" as deferred. This epic is the basic subset only and
does not change that deferral for the rest.

## Dependencies

- Prior epic/story IDs: Epic 5 (payments and reversals are the invoice-income
  source), Epic 4 (receipt storage), Epic 6 (firm settings, CSV export pattern),
  Epic 2 and Epic 3 (optional client and case links).
- Required technical decision: ADR 0015 accepted by the Product Owner.
- Numbering: migration `0017`, ADR `0015`, stories TD-901–TD-910.

## Unscheduled backlog — 35 points

Stories are unscheduled. Sequence them after Product Owner approval of this PRD and
ADR 0015. TD-901 comes first; TD-908 and TD-909 come last.

### TD-901 — Bookkeeping contracts, permissions, and schema — 5 points

**User story:** As the firm, I want a safe data foundation for the books so that
every later story shares one set of rules.

- [x] Add Zod contracts and DTOs in `packages/shared` for categories, entries
      (expense and other income), receipts, reversals, reports, and period settings.
- [x] Add permissions `bookkeeping.read`, `bookkeeping.manage`, and
      `bookkeeping.reverse` to the `ROLE_DEFINITIONS` catalog: read for administrator,
      manager, and billing; manage for administrator and billing; reverse for
      administrator and manager. Other roles get none.
- [x] Migration `0017` creates the tables with UUIDv7 IDs, integer minor-unit
      amounts greater than zero, integer `version`, UTC timestamps, and a
      checksummed manifest entry.
- [x] Database triggers make posted entries and reversals immutable and
      undeletable, and reject a reversal of a reversal or a second reversal of the
      same entry.
- [x] Role-matrix tests prove each permission for each role.

### TD-902 — Category list — 3 points

**User story:** As bookkeeping staff, I want a simple category list so that entries
are classified consistently.

- [x] Seed a flat list of income and expense categories (for example rent,
      salaries, utilities, software, government fees, bank charges).
- [x] Create, rename, and archive a category with `If-Match`. Archived categories
      stay on old entries and cannot be picked for new ones.
- [x] A category cannot be deleted. Names are unique per kind, ignoring case.
- [x] Audit events record each change.

### TD-903 — Expense drafts and posting — 5 points

**User story:** As bookkeeping staff, I want to record an expense as a draft and
post it so that the books hold only reviewed entries.

- [x] A draft has date, category, vendor (free text with autocomplete from past
      entries), payment method (existing method values), gross amount in PKR,
      description, optional client and case link, and a reimbursable flag.
- [x] Drafts are editable and deletable with `If-Match`. Posting needs an
      `Idempotency-Key` and a request ID, and a retry returns the original outcome.
- [x] The person who created a draft may post it. Both actions are audited.
- [x] A client or case link must refer to an existing record the user may see.
- [x] A posted entry cannot be edited or deleted.

### TD-904 — Receipt attachments — 3 points

**User story:** As bookkeeping staff, I want to attach receipts to an expense so
that the paper trail is in one place.

- [x] Store receipts through `DocumentStorageProvider` as a firm-level document
      type that needs no client. Business logic stores only provider-neutral IDs.
- [x] Allow one or more receipts per expense, with the existing size and type
      limits and idempotent upload completion.
- [x] Receipts can be added to a draft and to a posted expense, and downloads are
      audited. Receipt contents never appear in logs, audit events, or CSV.
- [x] Show clear states when the storage provider is unavailable or needs
      reconnecting.

### TD-905 — Other income — 3 points

**User story:** As bookkeeping staff, I want to record income that is not an
invoice payment so that reports show the firm's full income.

- [x] Other income uses the same draft, post, and audit rules as expenses, with an
      income category, source description, date, method, and amount.
- [x] It never duplicates invoice payments. The form states that client invoice
      payments are counted automatically.

### TD-906 — Reverse a posted entry — 3 points

**User story:** As a manager, I want to correct a posted entry with a linked
reversal so that history is never rewritten.

- [x] Reversing needs `bookkeeping.reverse`, a reason, an `Idempotency-Key`, and a
      request ID. It creates a linked reversal entry and leaves the original intact.
- [x] An entry can be reversed once, and a reversal cannot itself be reversed.
      Concurrent attempts produce one reversal.
- [x] Reversals take effect on their own posting date and are refused in a locked
      period (TD-907).

### TD-907 — Fiscal year and period lock — 3 points

**User story:** As an administrator, I want to set the fiscal year and lock closed
periods so that finished periods stay fixed.

- [x] Firm settings hold the fiscal-year start month, default July, and a
      "lock books through" date. Only an administrator can change either, with
      `If-Match` and an audit event.
- [x] Posting or reversing with a date on or before the lock date is refused with a
      Problem Details error. Drafts may be saved in a locked period but not posted.
- [x] Dates use `Asia/Karachi`.

### TD-908 — Reports — 5 points

**User story:** As a manager, I want income and expense reports so that I can see
how the firm is doing.

- [x] Monthly income and expense summary.
- [x] Profit and loss for any range, with income by source (invoice payments and
      other income), expenses by category, and net. Quick ranges: month, quarter,
      fiscal year.
- [x] Unbilled reimbursable expenses list, with client and case.
- [x] Cash basis: invoice income is derived live from `payments` and
      `payment_reversals` by received date; entry reversals net out in the period
      they are posted. Draft entries are excluded.
- [x] Totals on every report reconcile with the underlying queries, with tests
      that prove it, following the Epic 6 dashboard reconciliation approach.

### TD-909 — CSV export — 2 points

**User story:** As a manager, I want to export a report so that I can share it with
the firm's accountant.

- [x] Each report exports CSV with the same filters as the screen.
- [x] Exports are audited, guard against spreadsheet formula injection, and omit
      receipt contents and any sensitive identifiers.

### TD-910 — Books area and help — 3 points

**User story:** As bookkeeping staff, I want one place for the books so that I do
not hunt through billing screens.

- [x] A top-level Books area with Expenses, Other income, Categories, and Reports
      tabs, visible only to roles with `bookkeeping.read`. Users without
      `bookkeeping.manage` see no create or edit controls.
- [x] Loading, empty, error, stale, and permission-denied states, with axe tests.
- [x] Update the training guide, in-app help topic in `packages/web/src/help.ts`,
      and UAT scenarios in `assets/uat-data.js`. Rebuild the search index with
      `node docs/training/tools/build-search-index.mjs`.

## Analytics and audit events

- `bookkeeping.category.created`, `.renamed`, `.archived` — category ID and name.
- `bookkeeping.entry.drafted`, `.posted`, `.reversed`, `.draft_deleted` — entry ID,
  kind, category ID, amount, and date. Never receipt contents.
- `bookkeeping.receipt.added`, `.downloaded` — entry ID and document ID.
- `bookkeeping.period.locked` and `.fiscal_year_changed` — old and new values.
- `bookkeeping.report.exported` — report name and filters.

## Implementation notes

| Area | Expected change |
| --- | --- |
| Shared contracts | Zod schemas, DTOs, error codes, `bookkeeping.*` permissions |
| Domain service | `packages/api/src/domain/bookkeeping/`: posting, reversal, lock checks, report queries |
| Persistence | Migration `0017`: categories, entries, entry receipts, reversals, firm settings columns; immutability triggers |
| API | `/api/v1/bookkeeping/...` with Problem Details, cursor pagination, `If-Match`, idempotency |
| Web | `packages/web/src/pages/books/` |
| Tests | Unit, route, role-matrix, PostgreSQL race and trigger suites, web/axe, report reconciliation |

## Exit criteria

- Every story's acceptance criteria are checked against the current codebase with
  `/verify-epic`.
- Migration `0017` passes against a clean database and the manifest check.
- Staging demonstration of post, reverse, lock, report, and export, with no real
  client data.
- Training guide, in-app help, and UAT data match the shipped screens.
