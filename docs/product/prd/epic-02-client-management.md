---
title: "Epic 2: Client Management"
status: in_progress
version: 1.0
owners: [product, engineering]
last_reviewed: 2026-12-04
related:
  - ../roadmap.md
  - ../../technical/data-model.md
  - ../definition-of-done.md
---

# Epic 2: Client Management

## Scope

Deliver the protected client master record: individuals, AOPs (associations of persons), and companies, AOP membership, contacts, assignment, search, duplicate handling, onboarding details, closing (archive), and audit-safe activity.

**Out of scope:** tax cases, document uploads, client portal, fuzzy AI matching, and CSV import.

## Sprint 4 backlog — 21 points

### TD-201 — Client schema and validation — 3 points

**User story:** As staff, I want client records appropriate to an individual or business so that the firm has accurate master data.

- [x] Support client code, client type, legal/display name, encrypted CNIC/NTN, contacts, notes, assigned manager, and active/archive state.
- [x] Validate required fields by client type in shared schemas and server-side.
- [x] Generate stable client codes server-side.

### TD-202 — Create and view clients — 4 points

**User story:** As an authorized staff member, I want to create and view a client so that I can start managing their work.

- [x] Create a responsive client form with field-level validation and save feedback.
- [x] Show client summary, contacts, assignment, and safe activity history.
- [x] Restrict access by role and assignment rules.

### TD-203 — Update and concurrent edits — 3 points

**User story:** As staff, I want to update client details without silently overwriting a colleague’s change.

- [x] Require `If-Match`/ETag for client edits.
- [x] Return a conflict response for stale versions.
- [x] Present a refresh-and-review UI that preserves unsaved input for comparison.

### TD-204 — Search, filter, and pagination — 4 points

**User story:** As staff, I want to find clients quickly so that daily work does not depend on spreadsheets.

- [x] Search code, normalized name, phone, email, and exact blind-indexed identifier.
- [x] Filter by type, manager, and active/archive state.
- [x] Use cursor pagination and server-side filtering.
- [x] Provide empty and no-results states.

### TD-205 — Duplicate detection — 4 points

**User story:** As staff, I want duplicate warnings before creation so that the firm avoids split records.

- [x] Block exact identifier duplicates within the deployment.
- [x] Warn on matching email, phone, or high-confidence normalized name.
- [x] Allow only a manager or administrator to override non-exact warnings with a required reason.
- [x] Write override decisions to audit history.

### TD-206 — Archive and activity history — 3 points

_TD-209 renames archiving to **closing** in the product and adds a closing date and remarks. The state, endpoints, and rules below are unchanged._

**User story:** As a manager, I want to archive obsolete records without losing historical accountability.

- [x] Archive and restore clients with explicit confirmation.
- [x] Hide archived clients from default search and selection controls.
- [x] Mask sensitive field changes in activity and audit views.

## Implementation notes

- Contracts: `packages/shared/src/client.ts` (per-type Zod schemas, identifier,
  name, email, and phone normalization). Migration `0005_client_management.sql`.
- API: `packages/api/src/routes/clients.ts` → `domain/clients/client-service.ts`
  → `repositories/postgres-clients.ts` (and the in-memory double).
  `GET/POST /api/v1/clients`, `GET/PATCH /api/v1/clients/{id}`,
  `POST /api/v1/clients/{id}/archive|restore`, `GET /api/v1/clients/{id}/activity`,
  `POST /api/v1/clients/duplicate-check`, `GET /api/v1/clients/assignees`.
- CNIC/NTN are AES-256-GCM ciphertext plus an HMAC blind index and a masked
  form; the API never returns them unmasked
  ([ADR 0004](../../adr/0004-client-identifier-protection-and-visibility.md)).
- Visibility: `clients.read_all` (administrator, manager, billing, read-only)
  sees every client; consultants see clients they are the assigned manager of.
  Create, edit, archive, restore, and duplicate override need `clients.manage`.
- A stale `If-Match` returns `412 PRECONDITION_FAILED`, the conflict response
  used by every editable record; the edit form then shows the user's unsaved
  input beside the latest saved version.
- "Selection controls": no client picker exists yet. The list API hides
  archived clients unless `state` is set, so Epic 3 pickers inherit the rule.
- Tests: `packages/shared/src/client.test.ts`, `packages/api/src/routes/clients.test.ts`,
  `packages/api/src/crypto/identifier-protection.test.ts`, the client block in
  `packages/api/src/repositories/postgres.integration.test.ts`, and
  `packages/web/src/pages/clients/clients.test.tsx` (including axe checks).
- Release note: [Epic 2 release note](../release-notes/epic-02-client-management.md).
- Remaining for done: set `CLIENT_DATA_ENCRYPTION_KEY` and
  `CLIENT_IDENTIFIER_INDEX_KEY` in staging, apply migration `0005`,
  demonstrate the criteria on staging, and Sprint Review acceptance.

## Added after staging feedback

### TD-207 — Client groups — 5 points

**Added 2026-11-21; unscheduled.** The firm's staging testers asked to link clients
to the client who brought them in: for example, PGC (Punjab Group of Colleges)
with its owner's family and business partners, or Sh. Zaheer & Co. with its
family and business cases. The firm confirmed that every group head is itself a
client with a CNIC or NTN, and that the main analysis is billing by group.
Decisions are recorded in
[ADR 0010](../../adr/0010-client-groups-and-combined-invoices.md).

**User story:** As staff, I want to link a client to their parent client so that I
can filter and review the whole group's clients, cases, and billing together.

- [x] A client has an optional "Parent client". It is set from the client's create and edit form as part of the client's versioned (`If-Match`) update, needs `clients.manage`, and offers only active clients the user can see.
- [x] Groups are one level deep. A client cannot be its own parent, a client with members cannot be given a parent, and a client with a parent cannot be chosen as a parent. The server enforces this under a lock on the parent row, and a database trigger is the backstop.
- [x] Archiving a parent or a member keeps the link. An archived client cannot be chosen as a new parent.
- [x] Changing a client's parent writes a `client.group_changed` audit event with the client's code and the old and new parent codes only.
- [x] The client list has a "Group" filter (the parent and all its members) and a "Group" column. Client detail shows "Part of" on a member and a "Group members" list on a parent.
- [x] Case lists and work queues, and the invoice list, filter by group. Billing shows invoiced, paid, and outstanding totals for a group.
- [x] Group member lists and filters show only clients the user can see. Hidden members are not counted.
- [x] Tests cover the shared contract, the flat-group rules (including concurrent edits), visibility for consultants, the filters, the audit event, and the migration; the web pages pass axe checks.
- [x] The staff training guide, in-app help, and UAT scenarios describe groups.

**Later, not in this story:** a relationship type on the link (family, business
partner), a group filter in Epic 6 reports and the dashboard, and a parent
client column in the CSV import templates.

**Implementation notes (2026-11-21, implemented and verified locally with `/verify-story`):**

- Contracts: `parentClientId` on the create and update requests (omitted on an
  update keeps the link), `parentClient` and `groupMembers` on `Client`,
  `parentClient` and `memberCount` on list items, the `group` and `grouping`
  (`heads`, `eligible_parents`) client-list filters, `group` on case and
  invoice lists, and `GroupBillingTotalsSchema`.
- Migration `0011_client_groups.sql`: `clients.parent_client_id`, the
  `clients_not_own_parent` check, and the locking `clients_flat_group` trigger.
- Service: `ClientService` checks the rule, then locks the client and parent in
  ID order and re-checks inside the unit of work; `409 CLIENT_GROUP_INVALID`.
  `visibleGroupClientIds` resolves a group filter to visible clients for
  `CaseService` and `BillingService`. `GET /api/v1/invoices/group-totals`.
- Web: Parent client field, Group filter and column, "Part of", Group members
  card with group links, and group totals on Invoices.
- Tests: `packages/api/src/routes/client-groups.test.ts`, the client group
  routes in the role matrix (`authorization.test.ts`), the client-groups blocks
  in `packages/api/src/repositories/postgres.integration.test.ts` (trigger and
  a real concurrent race) and `postgres-billing.integration.test.ts` (case,
  queue, and invoice group filters, totals against the invoice rows, and
  visible-member group heads), and the TD-207 blocks in the client, case, and
  billing web tests (with axe checks).
- Client activity shows `client.group_changed` only to users who can see every
  parent client it names.
- Remaining for done: migration `0011` in staging, a staging demonstration of
  the TD-207 UAT scenarios, a real-browser keyboard and accessibility pass, and
  Sprint Review acceptance (which also moves ADR 0010 from `proposed`).

### TD-208 — Client types and AOP membership — 5 points

**Added 2026-12-03; unscheduled.** The firm files for individuals, associations of
persons (AOPs), and companies, and handles each differently, so a single
"business" type is too coarse. The firm also needs to record which of its
individual clients are members of which AOPs. One individual can belong to
several AOPs. The local and staging databases hold no client data, so existing
`business` clients do not need to be reclassified. Decisions are recorded in
[ADR 0014](../../adr/0014-client-types-and-aop-membership.md).

**User story:** As staff, I want to record whether a client is an individual,
an AOP, or a company, and which individual clients are members of each AOP, so
that client records match how the firm files for them.

- [x] The client type is Individual, AOP, or Company. `business` is removed from the shared contract, the database, the CSV import template, and the web app. The migration refuses to run while any `business` client exists.
- [x] An individual needs a CNIC, and an NTN is optional. An AOP and a company each need an NTN and never carry a CNIC. The shared contract and the API enforce this, and the database rejects a CNIC on any type other than individual. The type cannot change after creation.
- [x] An AOP has a list of members. Each member is an individual client and may carry an optional profit share, which the UI shows as a percentage and the database stores in basis points. The same individual cannot be listed twice on one AOP. An AOP has no minimum number of members and at most 50. An individual may belong to any number of AOPs, independently of client groups. A database trigger is the backstop that only an AOP has members and only an individual is a member.
- [x] The member list is edited from the AOP's edit form, as a full replacement inside the AOP's versioned (`If-Match`) update. Editing it needs `clients.manage` and `clients.read_all`. Only active individual clients can be newly added. When the entered shares do not total 100%, the form warns but still saves.
- [x] Changing the member list writes one `client.aop_members_changed` audit event. It records the AOP's code and the added, removed, and re-shared member codes with their old and new shares, and nothing else.
- [x] AOP detail shows a "Members" list with each member's share. Individual detail shows a read-only "AOPs" list with links to each AOP. Both lists show only clients the user can see and never count hidden ones. Archived clients stay listed with an "Archived" badge, and archiving or restoring either side keeps the link.
- [x] The client list type filter and the type selector offer Individual, AOP (shown as "AOP (Association of Persons)" in the selector), and Company. The client import accepts `individual`, `aop`, and `company` and rejects `business`. The synthetic sample import produces all three types.
- [x] Tests cover the shared contract (identifiers by type, member list rules), the migration (its `business` guard, the type and CNIC checks, the unique pair, and the trigger), the service and routes (permissions, `If-Match`, the archived-member rule, visibility for consultants, and the audit event), the import planner, and the web pages, which pass axe checks.
- [x] The staff training guide, in-app help, and UAT scenarios describe the three client types and AOP members. The data model and import documentation are updated.

**Later, not in this story:** importing AOP members by CSV, finding an AOP by a
member's name, directors or shareholders for companies, membership history by
tax year, and limiting services by client type. Client groups and combined
invoices accept every type unchanged.

**Implementation notes (2026-12-03, implemented and verified locally with `/verify-story`):**

- Contracts: `CLIENT_TYPES` is `individual | aop | company`; `members` on the
  AOP update request (omitted keeps the stored list; not accepted on create);
  `aopMembers` and `aopMemberships` on `Client`; `parseSharePercent`,
  `formatSharePercent`, and `aopSharesNeedWarning` shared with the web form.
- Migration `0015_client_types_and_aop_members.sql`: the `business` guard, the
  new type check, `clients_only_individual_has_cnic`, and `aop_members` with
  the `aop_members_types` trigger.
- Service: `ClientService.updateClient` checks the list before the write,
  locks members being added inside the unit of work and re-checks them, and
  writes `client.aop_members_changed`; `409 CLIENT_AOP_MEMBERS_INVALID`.
- Web: `AopMembersField` (search, add, share, remove, total warning) on the
  AOP's edit form and `AopLinksCard` ("Members" and "AOPs") on client detail.
- Tests: `packages/api/src/routes/aop-members.test.ts`; the TD-208 block in
  `packages/api/src/repositories/postgres.integration.test.ts` (migration
  guard, type and CNIC checks, trigger, an add blocked by an uncommitted
  archive, and two concurrent member edits); the TD-208 tests in
  `imports.test.ts`, `ops.test.ts`, the shared `client.test.ts`, and the web
  `clients.test.tsx` (with axe checks).
- Known edge cases, not fixed: an AOP edit that changes its own parent client
  and adds members can deadlock with a concurrent edit that makes one of
  those members a group member of the AOP; PostgreSQL aborts one with a
  generic error and no data is lost. The `addedCodes` audit value for 50
  members exceeds the 500-character metadata limit once client codes reach
  seven digits (`CL-1000000`).
- Remaining for done: migration `0015` in staging, a staging demonstration of
  the TD-208 UAT scenarios, a real-browser keyboard and accessibility pass,
  and Sprint Review acceptance (which also moves ADR 0014 from `proposed`).

### TD-209 — Client onboarding details and closing a client — 3 points

**Added 2026-12-04; unscheduled.** The firm wants to record when a client was
onboarded and any remarks from onboarding, and to close a client it no longer
manages, with a closing date and remarks. A closed client behaves exactly as an
archived one does today, so closing reuses the archive state. Decisions are
recorded in [ADR 0017](../../adr/0017-client-onboarding-and-closing.md).

**User stories:** As staff, I want to record the date a client was onboarded and
remarks about it, so that the firm knows when the relationship began and on what
terms. As a manager, I want to close a client that has left the firm, with a
closing date and remarks, so that the client stops appearing in daily work while
its history stays complete and the firm remembers why.

- [x] A client has an **onboarding date** and optional **onboarding remarks**. The date is entered by staff (it can be earlier than the day the record is created), defaults to today in the firm timezone (`Asia/Karachi`), and cannot be in the future. The remarks are free text of up to 1,000 characters, separate from Notes. Both are set on the New client form, edited on the Edit client form with the same `If-Match` rule as other fields, and shown on client detail. Changes are audited by field name only (`onboardedOn`, `onboardingRemarks`).
- [x] Existing clients get an onboarding date equal to the day their record was created in the firm timezone, and empty remarks.
- [x] Staff with `clients.manage` can **close** a client from its detail page. Closing needs a **closing date** (defaults to today; not in the future; not before the onboarding date) and **closing remarks** (5 to 500 characters, trimmed). Both are required and the dialog says what closing means before the action is taken.
- [x] Closing is **blocked while the client has open cases** (any case that is not completed, cancelled, or archived) with `409 CLIENT_HAS_OPEN_CASES` and a message naming how many. The check and the close run under the same client lock that case creation takes, so a case cannot be opened in between (case creation rechecks the client after taking that lock). Unpaid invoices do not block closing: the dialog warns staff who can read billing, and invoices, payments, and documents stay readable and payable.
- [x] A closed client is an archived client: it is hidden from default search and pickers, cannot be edited, receives no new cases or invoices, and is skipped by imports and the monthly sales tax job. Group and AOP links are kept. The product says **Closed** (badge, filter, buttons, activity); the API and database keep `archived`.
- [x] Staff with `clients.manage` can **reopen** a closed client with a required remark (5 to 500 characters). Reopening clears the closing date and remarks from the record; `onboarding date` is unchanged.
- [x] Closing writes `client.archived` with the closing date and remarks; reopening writes `client.restored` with the remark and the previous closing date. Client activity shows the closing date and remarks, and the reopening remark, on those entries.
- [x] Client detail shows Onboarded on and Onboarding remarks, and, for a closed client, Closed on and Closing remarks. The client list shows an Onboarded column and, for closed clients, the closing date, and its status filter reads Active, Closed, and Active and closed. A client archived before this change shows "Not recorded" for the closing date and remarks.
- [x] The database enforces that closing details exist only on an archived client, that a closing date and remarks are set together, that remarks are not blank, and that the closing date is not before the onboarding date.
- [x] Closing and reopening need only `clients.manage` (administrator and manager); no role or permission is added.
- [x] Tests cover the shared contracts (dates, remark lengths), the service and routes (defaults in the firm timezone, backdating, future and invalid dates, `If-Match`, required close and reopen bodies, the closing-date rules, the open-case block, the activity entries, permissions), the PostgreSQL constraints and a real open case, and the web form, list, detail, and dialogs, which pass axe checks.
- [x] The staff training guide, in-app help, UAT scenarios, data model, and release notes describe onboarding details and closing.

**Later, not in this story:** CSV import columns for onboarding date, onboarding remarks, and closing details (they need a new `clients` template version; until then an imported client is onboarded on the day of the import and no closing details are imported), a fixed list of closing reasons, a report of clients by onboarding or closing date, a history of repeated close and reopen cycles on the record (the audit trail holds it today), and closing a whole client group at once.

**Implementation notes (2026-12-04):**

- Contracts: `ClientDateSchema`, `OnboardingRemarksSchema`, `ClientCloseRequestSchema`, `ClientReopenRequestSchema`, and the `onboardedOn`, `onboardingRemarks`, `closedOn`, `closingRemarks` fields on `Client` (the list item carries `onboardedOn` and `closedOn`); the activity entry carries `closedOn` and `remarks`.
- Migration `0019_client_onboarding_and_closing.sql`: the four columns, the backfill from `created_at` in the firm timezone, and the three check constraints.
- Service: `ClientService.closeClient` and `reopenClient` replace `setArchived`; `POST /clients/{id}/archive` takes `{ closedOn, closingRemarks }` and `POST /clients/{id}/restore` takes `{ remarks }`. `CaseRepository.countOpenForClient` is the open-case check.
- Web: `ClientStateDialog` (close and reopen forms), an Onboarding card on the client form, the detail and list changes above.
- Tests: the TD-209 blocks in `packages/api/src/routes/clients.test.ts`, `packages/api/src/routes/cases.test.ts` (open-case block and a close landing during case creation), `packages/shared/src/client.test.ts`, `packages/api/src/repositories/postgres.integration.test.ts` (constraints, the migration backfill, an open case, and a close racing a new case), and `packages/web/src/pages/clients/clients.test.tsx`.
- Server messages that told staff to "Restore" a closed client now say "Reopen".
- Verified locally with `/verify-story` (2026-12-04, second pass): all criteria met after the case-creation lock recheck, the race and backfill tests, and the Closed wording were added. "Demonstrated on staging" is still open.
- Remaining for done: migration `0019` in staging, a staging demonstration of the TD-209 UAT scenarios, a real-browser keyboard and accessibility pass of the close and reopen dialogs, and Sprint Review acceptance (which also moves ADR 0017 from `proposed`).

## Exit criteria

- A client can be created, searched, updated, archived (closed), and restored (reopened) by authorized users.
- Duplicate and stale-update behavior are tested.
- CNIC/NTN is encrypted at rest and never appears unmasked in logs.
