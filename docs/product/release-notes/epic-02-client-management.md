---
title: "Release note: Epic 2 client management"
status: draft
version: 1.0
owners: [product, engineering]
last_reviewed: 2026-11-10
related:
  - ../prd/epic-02-client-management.md
  - ../../adr/0004-client-identifier-protection-and-visibility.md
---

# Release note: Epic 2 client management (TD-201–TD-206)

Draft until staging demonstration and Sprint Review acceptance.

## What users can do

- **Clients area** in the navigation for every role. Administrators, managers,
  billing, and read-only users see all clients; consultants see the clients
  they are the assigned manager of.
- **Create clients** (administrators and managers) as an individual (CNIC
  required, NTN optional) or a business (NTN required), with a display name,
  up to 10 contacts with one primary, notes, and an assigned manager. Codes
  such as `CL-00001` are assigned automatically.
- **Duplicate checks before creation.** A matching CNIC or NTN is blocked and
  links to the existing client, even if it is archived. A matching email,
  phone, or name shows a warning; a manager or administrator may continue with
  a written reason, which is recorded in the client's history.
- **Edit safely.** If a colleague saved first, the form keeps your input and
  shows it beside the latest saved values, so you can save yours on top or
  discard it.
- **Search and filter** by client code, name (ignoring case, punctuation, and
  suffixes like "Pvt. Ltd."), phone (national or international form), email,
  or an exact CNIC/NTN; filter by type, manager, and status; page through
  results.
- **Archive and restore** with a confirmation. Archived clients are hidden from
  the default list and cannot be edited until restored.
- **Activity history** on each client: who created, changed, archived, or
  restored it and which fields changed. Values are never shown; identifiers
  appear masked.

CNIC and NTN are always shown masked (`•••••-••••567-1`). There is no way to
view a full identifier in this release.

## Data changes

- Migration `0005_client_management.sql` (forward-only): tables `clients` and
  `client_contacts`, sequence `client_code_seq`, permission `clients.read_all`
  granted to administrator, manager, billing, and read-only, and an audit-event
  index for per-record history.
- No existing rows are changed. Consultants' effective client access narrows
  from "all" (no clients existed before) to "assigned".

## Operational actions

1. Generate two **different** keys per environment and store them as Worker
   secrets (see [environments](../../technical/environments.md#secret-sets)):

   ```bash
   openssl rand -base64 32 | tr '+/' '-_' | tr -d '='   # run twice: one value per key
   pnpm exec wrangler secret put CLIENT_DATA_ENCRYPTION_KEY --env staging
   pnpm exec wrangler secret put CLIENT_IDENTIFIER_INDEX_KEY --env staging
   ```

   Keep an offline escrow copy with the other deployment secrets. Losing the
   index key breaks duplicate blocking and identifier search; losing the
   encryption key loses the stored ciphertext. Without the keys, creating a
   client returns `503` and nothing is stored in plaintext.
2. Apply migration `0005` before deploying the API (`pnpm db:migrate`, run by
   the staging delivery workflow).
3. Use synthetic client data only until TD-709 and TD-710 pass.

## TD-207 client groups (added after staging feedback)

Staff can link a client to the client who brought them in, its **parent
client**, and review the whole group together.

- The client form has a **Parent client** field (managers and administrators).
  It is saved with the client's versioned edit and offers active clients that
  are not themselves part of a group.
- Groups are one level deep. A client cannot be its own parent, a member
  cannot be a parent, and a group head cannot be given a parent. Conflicting
  edits return `409 CLIENT_GROUP_INVALID`.
- Archiving a head or a member keeps the link; an archived client cannot be
  chosen as a new parent.
- The client list has a **Group** filter and column. A member's page shows
  **Part of**; a head's page lists its **Group members** with links to the
  group's clients, cases, and billing.
- Cases, work-queue counts, and invoices filter by group. The invoice list
  shows the group's invoiced, paid, and outstanding totals
  (`GET /api/v1/invoices/group-totals`), counting finalized invoices only.
- Grouping never widens access: hidden members are neither listed nor counted.
- Changing a parent writes `client.group_changed` with client codes only.

### Data changes

- Migration `0011_client_groups.sql` (forward-only): `clients.parent_client_id`
  with a self-reference, the `clients_not_own_parent` check, the
  `clients_flat_group` trigger, and a partial index. Existing clients have no
  parent; no backfill.

### Operational actions

1. Apply migration `0011` before deploying the API (`pnpm db:migrate`, run by
   the staging delivery workflow). No new secrets.
2. Demonstrate the TD-207 UAT scenarios on staging with synthetic clients.

## TD-208 client types and AOP membership

The **Business** client type is replaced by **AOP (Association of Persons)**
and **Company**, and an AOP can list the individual clients who are its
members. See [ADR 0014](../../adr/0014-client-types-and-aop-membership.md).

- The client type is Individual, AOP, or Company. An AOP and a company need
  an NTN and never carry a CNIC. Lists and badges show "AOP"; the type
  selectors spell it out. The client list filters by the three types.
- An AOP's Edit form has a **Members** section (managers and administrators):
  search for active individual clients, add them, and give each an optional
  profit share. At most 50 members. Shares that do not add up to 100% warn
  but still save.
- One person can be a member of several AOPs, independently of client groups.
- An AOP's page shows **Members** with shares; an individual's page shows the
  **AOPs** they belong to. Both list only clients the user can see.
- Archiving either side keeps the link. A company, another AOP, or an
  archived person cannot be newly added (`409 CLIENT_AOP_MEMBERS_INVALID`).
- Changing members writes `client.aop_members_changed` with client codes and
  shares only.
- The clients import template accepts `individual`, `aop`, and `company` and
  rejects `business`. AOP members are not imported.

### Data changes

- Migration `0015_client_types_and_aop_members.sql` (forward-only): the new
  `client_type` check, `clients_only_individual_has_cnic`, and the
  `aop_members` table with its `aop_members_types` trigger. It stops if any
  `business` client exists.

### Operational actions

1. Confirm the target database has no `business` clients (local and staging
   held no clients), then apply migration `0015` before deploying the API
   (`pnpm db:migrate`, run by the staging delivery workflow). No new secrets.
2. Demonstrate the TD-208 UAT scenarios on staging with synthetic clients.

# Release note: TD-209 client onboarding details and closing a client

Draft until staging demonstration and Sprint Review acceptance.

## What users can do

- **Record when a client was onboarded.** New client and Edit client have an
  **Onboarding** section with an onboarding date (today by default, earlier
  dates allowed, no future dates) and optional onboarding remarks. Client
  detail shows both, and the client list has an Onboarded column.
- **Close a client the firm no longer manages.** Administrators and managers
  press **Close client** on the client page and give a closing date and
  closing remarks. A closed client leaves daily lists and pickers and cannot
  be edited, but its cases, invoices, payments, documents, and activity stay.
  Closing is refused while the client has open cases; unpaid invoices only
  show a warning.
- **Reopen a client** with a short remark. The closing date and remarks are
  cleared from the record and stay in the activity history.
- The client list status filter now reads Active, Closed, and Active and closed
  (it was Archived). Clients archived earlier appear as Closed with the closing
  date and remarks "Not recorded".

## Data changes

- Migration `0019_client_onboarding_and_closing.sql` (forward-only): adds
  `onboarded_on`, `onboarding_remarks`, `closed_on`, and `closing_remarks` to
  `clients`, backfills `onboarded_on` from each client's creation date in the
  firm timezone, and adds the closing-detail checks.

## Behavior changes for integrators

- `POST /api/v1/clients/{id}/archive` now requires a JSON body with
  `closedOn` and `closingRemarks`, and `POST /api/v1/clients/{id}/restore`
  requires `remarks`. A client with open cases returns
  `409 CLIENT_HAS_OPEN_CASES`. The client resources gain `onboardedOn`,
  `onboardingRemarks`, `closedOn`, and `closingRemarks`.
- CSV import does not carry the new fields yet; an imported client is
  onboarded on the import date.

## Operational actions

1. Apply migration `0019` before deploying the API (`pnpm db:migrate`, run by
   the staging delivery workflow). No new secrets.
2. Demonstrate the TD-209 UAT scenarios on staging with synthetic clients.
