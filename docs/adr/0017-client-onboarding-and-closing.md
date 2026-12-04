---
title: "ADR 0017: Client onboarding details and closing a client"
status: proposed
version: 1.0
owners: [product, engineering]
last_reviewed: 2026-12-04
related:
  - ../product/prd/epic-02-client-management.md
  - ../technical/data-model.md
  - ./0004-client-identifier-protection-and-visibility.md
  - ./0010-client-groups-and-combined-invoices.md
---

# ADR 0017: Client onboarding details and closing a client

Status is `proposed` until the Product Owner accepts TD-209 in Sprint Review.

## Context

The firm records when it took a client on and any remarks from onboarding. A
client may also leave the firm. From then on the firm no longer manages the
client, but its history (cases, invoices, payments, documents, activity) must
stay readable and reportable. Staff need to say when and why.

TaxDesk already has a client state, `active` or `archived` (TD-206). An
archived client is hidden from default lists and pickers, cannot be edited,
cannot receive new cases or invoices, is skipped by imports and by the monthly
sales tax job, and keeps its group and AOP links. That is exactly how a client
the firm no longer manages should behave.

## Decisions

1. **Closing reuses the archive state.** "Closed" is the user-facing name for
   an archived client. A second status (for example `closed` next to
   `archived`) was rejected: every skip rule already keys off `deleted_at`, and
   two states would invite "closed but not archived" combinations with no
   defined behavior. The wire and database names (`archived`, `/archive`,
   `/restore`, `deleted_at`) are unchanged, so existing integrations keep
   working. Case, service, and bookkeeping archives keep their own wording.
2. **Onboarding details are staff-entered facts.** `onboarded_on` is a
   calendar date (the day the firm took the client on, in the firm timezone),
   not the record's `created_at`: clients are often onboarded before they are
   entered. It is required in the database. The API defaults it to today in
   the firm timezone, allows backdating, and rejects a future date.
   `onboarding_remarks` is one optional text field (1000 characters), separate
   from `notes`. Existing clients are backfilled from `created_at` in the firm
   timezone.
3. **Closing records a date and remarks.** Closing needs a closing date (default
   today, not in the future, not before the onboarding date) and closing
   remarks (5–500 characters). There is no reason dropdown; free text is enough
   and a list of reasons can be added later without breaking the contract.
   Clients archived before this change keep no closing details.
4. **Closing is blocked by open cases.** A client with a case that is not
   completed, cancelled, or archived cannot be closed
   (`409 CLIENT_HAS_OPEN_CASES`). The check runs under the same client row lock
   that case creation takes. Case creation reads the client before it takes
   that lock, so it rechecks that the client is still open after taking it
   (`409 CLIENT_ARCHIVED`); without the recheck a case could be opened on a
   client closed in between. The monthly job already rechecked. An unpaid invoice balance does not block: the firm may still need
   to collect, and payments stay possible. The web dialog shows a warning for
   staff who can read billing.
5. **Reopening needs a remark and clears the closing details.** The record then
   describes the client as it is now. The closing date and both remarks stay in
   the audit trail (`client.archived` carries `closedOn` and `remarks`;
   `client.restored` carries `remarks` and `previousClosedOn`) and in the
   client's activity. `onboarded_on` never changes on reopen.
6. **Permissions are unchanged.** Closing and reopening need `clients.manage`,
   as archive and restore do. No role or permission is added.
7. **Database backstops.** Closing details exist only on an archived client, a
   date and remarks are set together, remarks are not blank, and the closing
   date is not before the onboarding date.

## Consequences

- No new endpoint and no new status. `POST /clients/{id}/archive` now needs a
  body (`closedOn`, `closingRemarks`) and `POST /clients/{id}/restore` needs
  one (`remarks`). The in-repo web app is the only caller.
- CSV import gives an imported client today's date as its onboarding date and
  does not import onboarding or closing details. Import columns for them are a
  later change (they need a new template version).
- A report of clients by closing date or reason is possible later; the date is
  a column and the remarks are text.
