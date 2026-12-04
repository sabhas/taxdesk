---
title: TaxDesk domain model and invariants
status: accepted
version: 1.0
owners: [engineering]
last_reviewed: 2026-11-11
related:
  - architecture.md
  - ../taxdesk-implementation-plan.md
---

# Domain model and invariants

## Core relationships

```text
User ──< Role Assignment
Client (group head) ──< Client (member; one level, TD-207)
Client ──< Tax Case ──< Case Checklist Item
                         ├──< Document
                         ├──< Case Status History
                         └──< Invoice ──< Invoice Item
                                           └──< Payment ──< Payment Reversal
Storage Connection
Audit Event
```

## Shared record rules

- All business tables contain `id`, `created_at`, `updated_at`, and `version`; archive-capable tables also contain `deleted_at`.
- IDs are UUIDv7. Timestamps are UTC ISO-8601 values.
- Business identifiers such as invoice numbers are unique within the deployment.
- Each deployment contains one firm only; its data is isolated by its dedicated application, database, secrets, and storage connection.

## Operational tables

The migration ledger (`taxdesk_migration_ledger`) is operational metadata rather
than a business table: it records the name, SHA-256 checksum, UTC timestamp,
duration, and applying database role of each forward-only migration. It is
bootstrapped by the migration runner and is never edited by hand. See
[migrations.md](migrations.md) for the schema, checksum rules, and rollback
policy.

## Identity tables

Migration `0002_identity_and_authorization.sql` adds `firm_settings` (a
singleton enforced by a constant unique index), `roles`, `permissions`,
`role_permissions`, `users`, `user_roles`, `sessions`, `activation_tokens`,
`login_challenges`, `mfa_credentials`, `mfa_recovery_codes`, `auth_attempts`,
and `audit_events`. Migration `0003_consultant_assigned_case_work.sql` adds the
`cases.work_assigned` permission. Migration `0004_username_sign_in.sql` replaces
the email columns with a unique, permanent, lowercase `username`. The role/permission matrix lives in
`ROLE_DEFINITIONS` in `@taxdesk/shared`; a seed test fails if the SQL and the
shared catalog drift.

- Users are `invited` (no password hash), `active`, or `deactivated` (with
  `deactivated_at`); database checks enforce both pairings. Deactivation never
  deletes a user, so audit history keeps its actor references.
- Sessions, activation/reset links, MFA login challenges, and recovery codes
  store only SHA-256 digests of their random values. TOTP secrets are
  AES-256-GCM ciphertext with a `key_version`. Password hashes are versioned
  PBKDF2-HMAC-SHA-256 strings.
- `auth_attempts` stores hashed account and network keys only, never a username
  or IP address, and is pruned after 24 hours.
- `audit_events` is append-only: a trigger rejects every `UPDATE` and `DELETE`.
  Metadata is a flat object of scalar values and never holds credentials,
  tokens, or secrets.

## Client tables

Migration `0005_client_management.sql` adds `clients`, `client_contacts`, the
`client_code_seq` sequence, the `clients.read_all` permission, and an
`audit_events (entity_type, entity_id, id DESC)` index for per-record activity.
See [ADR 0004](../adr/0004-client-identifier-protection-and-visibility.md).

- `client_code` (`CL-00001`) is drawn from `client_code_seq` server-side and is
  never reused, even after a rolled-back create.
- `client_type` is `individual` (CNIC required, NTN optional), `aop`
  (association of persons), or `company`; an AOP and a company need an NTN and
  never carry a CNIC. Migration `0015` replaced the original `business` type
  (see [Client types and AOP members](#client-types-and-aop-members-td-208)).
  Required fields by type are enforced by the shared Zod contract and the API;
  the database enforces that only an individual has a CNIC. The type cannot
  change after creation.
- Each identifier is a triple of `*_ciphertext`, `*_blind_index`, and
  `*_masked` that is all-null or all-set (check constraints). Partial unique
  indexes on the blind indexes block exact duplicates deployment-wide,
  including archived clients. Plaintext identifiers are never stored.
- `normalized_name` and `normalized_display_name` hold the lowercase,
  punctuation-free, suffix-stripped name used for search and duplicate
  warnings. Contacts store `email_normalized` (lowercase) and
  `phone_normalized` (digits in international form, `0300…` → `92300…`).
- `deleted_at` is the archive timestamp. Archived clients keep every relation
  and their history and are excluded from default search and selection.
- `client_contacts` rows belong to one client, have a unique `position`, at
  most one `is_primary` row per client, and need an email or a phone. An edit
  replaces the client's contact set inside the client's versioned update.
- Client edits use `version` with `If-Match`; a stale version returns `412`.
- Client audit events (`client.created`, `client.updated`, `client.archived`,
  `client.restored`, `client.duplicate_override`, and later
  `client.group_changed` and `client.aop_members_changed`) record changed field names,
  masked identifiers, and override reasons only, never field values, notes,
  or contact details.

### Client groups (TD-207)

Migration `0011_client_groups.sql` adds `clients.parent_client_id`, a nullable
self-reference to the group head, with a partial index for member lookups. See
[ADR 0010](../adr/0010-client-groups-and-combined-invoices.md). There is no
group table and no group name: a group is named after its head.

- Groups are one level deep. The check `clients_not_own_parent` rejects a
  client as its own parent. The trigger `clients_flat_group` rejects a parent
  that has a parent, and a parent given to a client that has members. It locks
  the parent row, so two concurrent writes that would together build a chain
  are serialized and the second fails (`23514`).
- The API enforces the same rule first, inside the client's versioned update:
  it locks the client and the new parent in ID order, re-reads them, and
  checks the rule. A violation returns `409 CLIENT_GROUP_INVALID` with a field
  error on `parentClientId`. An omitted `parentClientId` keeps the stored link.
- Archiving does not cascade and keeps the link. An archived client cannot be
  chosen as a new parent; an existing link to an archived head is kept.
- Grouping never grants access. Member lists, member counts, and group filters
  include only clients the user can see. A group filter on cases or invoices
  resolves to the visible client IDs of the group before the query runs.
- Group billing totals (`GET /api/v1/invoices/group-totals`) sum
  `total_minor`, `paid_minor`, and `outstanding_minor` of finalized invoices
  of those clients; drafts and void invoices are not counted.
- `client.group_changed` records `clientCode`, `previousParentCode`, and
  `parentCode` only. A parent-only edit writes no `client.updated` event.
  Client activity shows the event only to users who can see every parent
  client it names.
- Existing clients have no parent; no backfill is needed. Combined group
  invoices (TD-511) come in migration `0012` (below).

### Client onboarding and closing (TD-209)

Migration `0019_client_onboarding_and_closing.sql` adds four columns to
`clients`. See [ADR 0017](../adr/0017-client-onboarding-and-closing.md).

- `onboarded_on` (`date`, required): the day the firm took the client on, in
  the firm timezone. The migration backfills it from `created_at` in the firm
  timezone. The API defaults it to today and rejects a future date.
- `onboarding_remarks` (`text`, default empty, at most 1000 characters).
- `closed_on` (`date`) and `closing_remarks` (`text`, 1–500 characters after
  trimming): set only while the client is closed.
- **Closed is archived.** A client is closed when `deleted_at` is set; closing
  sets `closed_on` and `closing_remarks` in the same write, reopening clears
  all three. Clients archived before the migration keep both closing columns
  `NULL`.
- Checks: `clients_closing_details_together` (both or neither),
  `clients_closing_details_need_archive` (only while `deleted_at` is set), and
  `clients_closed_not_before_onboarded`.
- The API refuses a close while `tax_cases` holds an open case for the client
  (`deleted_at IS NULL` and status kind not `completed` or `cancelled`),
  checked under the same `clients` row lock that case creation takes.
  `CLIENT_HAS_OPEN_CASES` is `409`. Closing and reopening are
  `POST /clients/{id}/archive` (`closedOn`, `closingRemarks`) and
  `POST /clients/{id}/restore` (`remarks`), each guarded by `If-Match`.
- `client.archived` records `clientCode`, `closedOn`, and `remarks`;
  `client.restored` records `clientCode`, `remarks`, and `previousClosedOn`.
  Client activity shows them. An edit of the onboarding date or remarks is a
  `client.updated` event naming `onboardedOn` and/or `onboardingRemarks`
  only; creation records `onboardedOn`.
- CSV import sets `onboarded_on` to the import date for a new client and
  leaves the onboarding and closing columns of an updated client unchanged.

### Client types and AOP members (TD-208)

Migration `0015_client_types_and_aop_members.sql` replaces the `business`
client type with `aop` and `company` and adds `aop_members`. See
[ADR 0014](../adr/0014-client-types-and-aop-membership.md).

- The migration stops (`check_violation`) while any `business` client exists.
  It needs a database without clients of that type; local and staging held no
  clients when it shipped, so nothing is reclassified.
- `clients_client_type_check` allows `individual`, `aop`, and `company`.
  `clients_only_individual_has_cnic` replaces `clients_business_has_no_cnic`.
- `aop_members` has `aop_client_id`, `member_client_id`, an optional
  `share_basis_points` (1–10000, so 3333 is 33.33%), and `created_at`. The
  primary key is the pair, so a person is listed once per AOP;
  `aop_members_not_self` rejects an AOP listing itself; the index
  `aop_members_member_idx` serves an individual's AOP list. Rows are replaced,
  not versioned: the AOP's `version` guards the list.
- The trigger `aop_members_types` requires the AOP side to be an `aop` and the
  member side an `individual` (`23514`). A client's type never changes, so the
  check cannot go stale.
- Membership is independent of client groups: an individual may belong to any
  number of AOPs and also have a `parent_client_id`.
- The API owns the remaining rules. The list is a field of the AOP's
  `If-Match` update (`members`, omitted to keep the stored list) and needs
  `clients.manage` and `clients.read_all`, so a full replacement never drops a
  member the editor cannot see. At most 50 members. A member being added must
  be an active individual the editor can see; its row is locked inside the
  unit of work so a concurrent archive is seen. A violation returns
  `409 CLIENT_AOP_MEMBERS_INVALID` with a field error on `members`. Members
  already on the list may stay when archived.
- Shares that do not total 10000 produce a warning in the web form, never an
  error.
- Archiving either side keeps the link. Responses carry `aopMembers` (on an
  AOP) and `aopMemberships` (on an individual), with visible clients only and
  no count of hidden ones.
- `client.aop_members_changed` records `clientCode`, `memberCount`, and
  comma-separated `addedCodes`/`addedShares`, `removedCodes`/`removedShares`,
  and `resharedCodes`/`previousShares`/`shares`; no names or identifiers. A
  members-only edit writes no `client.updated` event. Client activity shows
  the event only to users who can see every client it names.

### Combined group invoices (TD-511)

Migration `0012_combined_group_invoices.sql` adds `invoices.billing_mode`
(`individual`, the default for every existing invoice, or `combined`) and, on
`invoice_items`, `client_id`, `case_id`, `client_code_snapshot`, and
`client_name_snapshot`, with partial indexes on the line case and client. See
[ADR 0010](../adr/0010-client-groups-and-combined-invoices.md).

- A combined invoice is addressed to a group head (`invoices.client_id`) and
  has no invoice-level case (check `invoices_combined_has_no_case`). The API
  creates one only from a client that is not a member and has at least one
  visible member (`409 CLIENT_NOT_GROUP_HEAD`).
- Every line of a combined invoice names its client, the head or a member of
  the head, and optionally one of that client's cases. Lines of an individual
  invoice name no client, case, or snapshot, and the 0008 rule that the
  invoice's case belongs to its client is unchanged. The rewritten
  `taxdesk_guard_invoice_item` trigger enforces both; the API answers first
  (`400` for a missing client or a foreign case, `409 INVOICE_LINE_NOT_IN_GROUP`
  for a client outside the group, `409 CLIENT_ARCHIVED`/`CASE_ARCHIVED`).
- Finalization locks the invoice, then the head and every line client in ID
  order (the order a group change uses), rechecks membership
  (`409 INVOICE_GROUP_CHANGED` with the line's field), and copies each line's
  client code and display name onto the line before the invoice is numbered.
  The rewritten `taxdesk_guard_invoice` trigger share-locks the same client
  rows on draft → finalized and rejects a combined invoice whose head has a
  parent or whose line lacks a snapshot or names a client outside the group.
  `billing_mode` is immutable. Lines stay frozen after finalization (0008), so
  a later group or name change never alters a finalized invoice or its PDF.
- The PostgreSQL repository maps a violation of these rules (`23514` on
  `invoice_items_combined_line`, `invoices_combined_group`,
  `invoices_combined_has_no_case`, or `invoice_items_case_needs_client`) to
  `CombinedInvoiceRuleError`. The service answers it with the same
  `409 INVOICE_GROUP_CHANGED` as its own check, never a `500`.
- Payments, reversals, and void act on the whole invoice. Group billing totals
  and the group filter count a combined invoice against the head; a member's
  own invoice list does not include it. The invoice list's `caseId` filter
  also matches a case on any line.
- A combined invoice is readable only by users who can read every line client
  and line case as well as the head.
- `GET /api/v1/invoices/{id}/billable-cases?clientId=` (`billing.manage`, a
  combined draft, a line client in the group) lists that client's active cases
  with the default line (service, tax year, service fee) and the other invoices,
  not void and readable by the user, that already bill each case. The editor
  shows these as a warning only.
- The invoice PDF of a combined invoice groups lines under each client name (as
  snapshotted) with a subtotal per client, then the discount and total. It
  prints names only, never a CNIC or NTN.
- Existing invoices become `individual` and existing lines have no client; no
  backfill is needed.

## Tax-case workflow tables

Migration `0006_tax_case_workflow.sql` adds `service_types`,
`workflow_templates`, `workflow_template_versions`, `tax_cases`,
`tax_case_code_seq`, `case_status_history`, `case_checklist_items`, and the
`services.manage` permission (administrator, manager). See
[ADR 0005](../adr/0005-case-workflow-integrity-and-authorization.md).

- `service_types` hold a name (unique among active services), a default fee in
  integer minor units (`default_fee_minor`, paisa), a default deadline offset
  in days after the case is opened, a duplicate-case policy (`warn` or
  `block`), a required category, and a required workflow template (see
  service categories below). `deleted_at` archives a service; archived services
  keep their cases and cannot be chosen for new ones.
- A `workflow_template_versions.definition` is one JSON document with ordered
  `statuses` (key, name, kind `open`/`filed`/`completed`/`cancelled`, initial
  flag, checklist gate), allowed `transitions`, and ordered `checklist` items
  (key, label, document type, required, review required, instructions). The
  shared `WorkflowDefinitionSchema` validates its shape and
  `validateWorkflowDefinition` its rules (one open initial status, every
  status reachable, Filed/Completed gate on the checklist, terminal statuses
  have no way out, every other status has one). A template has at most one
  `draft`; `published` versions are immutable and never deleted (trigger).
- `tax_cases` copy the service name and fee, the template name and version
  number, and the version's statuses and transitions (`workflow_snapshot`)
  when opened. A trigger rejects changes to those columns, to `client_id`, and
  to `tax_year`. `case_code` (`TC-00001`) comes from `tax_case_code_seq` and is
  never reused. `due_date` is a calendar date; queues compare it with "today"
  in the firm timezone. `primary_consultant_user_id` may be null (unassigned
  queue); the reviewer is optional and never the primary consultant.
- The current status (`current_status_key`, `_name`, `_kind`) changes only by
  pointing `current_status_history_id` at a new `case_status_history` row that
  records exactly that change and is the case's newest row (trigger).
  `case_status_history` is append-only and keeps the note, actor, request ID,
  and time of every move, including the initial status.
- `case_checklist_items` are copied from the version and keep their own
  `version` for `If-Match`. States are `open` → `completed` → (`verified` |
  `rejected`); verification is only for review-required items and
  `reviewed_by` can never equal `completed_by` (check constraint). Items are
  never deleted. The checklist is locked once a case leaves an open status.
- Only `completed` or `cancelled` cases can be archived (`deleted_at`, check
  constraint); archived cases are read-only and cases are never deleted.
- Case audit events (`case.created`, `case.updated`, `case.status_changed`,
  `case.archived`, `case.duplicate_override`, `case.checklist_*`) record
  changed field names, new due dates, assignee IDs, status names, and
  checklist item labels. They never record notes or comments, which stay on
  the case.
- Queue lists and counts share one filter (`matchesCaseFilter` in memory,
  `caseFilterSql` in PostgreSQL); an integration test checks they agree.

### Service categories and service-owned workflows (TD-311)

Migration `0014_service_categories.sql` adds `service_categories`, renames
`service_types.default_workflow_template_id` to `workflow_template_id`, makes it
`NOT NULL`, and adds a required `service_types.category_id`. It needs an empty
service catalog and stops otherwise: local and staging were reset before it
shipped. See [ADR 0013](../adr/0013-service-categories-and-service-owned-workflows.md).

- `service_categories` hold a name (unique among active categories,
  case-insensitive), a description, a `sort_order` (0–9999, lower first, ties by
  name), `version`, and `deleted_at`. Categories are never deleted (trigger).
  The migration seeds Income Tax, Sales Tax, Sales Tax on Services, and Agri.
  Income Tax with fixed IDs and sort orders 10–40.
- Migration `0016_default_services_and_workflows.sql` seeds the firm's standard
  catalog: 11 shared `Default - ...` workflow templates, each published as
  version 1, and 38 services across the four categories (16, 14, 5, and 3). Service
  names carry their category prefix (`Income Tax - ITR Original`) because active
  service names are unique across the catalog. Fees start at 0 with a 30-day
  deadline and the `warn` duplicate policy. Each row is inserted only if no
  active row of that name exists, so it is safe on a non-empty catalog, and
  seeded rows are ordinary rows that managers may edit or archive.
- An active service always points at an active category. A trigger on
  `service_categories` refuses to archive a category with active services, and
  a trigger on `service_types` share-locks the category and refuses an active
  service in an archived one. The API also locks the category inside the
  write's transaction, so a concurrent archive and service write cannot both
  succeed; an integration test races them.
- A service's workflow template must have a published version (trigger).
  Published versions are never deleted, so a service can always open cases.
- Opening a case (and importing one) takes the latest published version of the
  service's template and snapshots it as before; the request no longer names a
  version. Changing a service's category or workflow affects only cases opened
  afterwards.
- Cases do not store a category. The case-list, case-report, and workload
  `category` filter resolves to the services currently in the category
  (`categoryServiceTypeIds`), so moving a service moves its existing cases in
  those filters.
- Audit events: `service_category.created`, `.updated`, `.archived`,
  `.restored`; `service_type.updated` records the previous and new category or
  workflow template ID when either changes.

## Document storage tables

Migration `0007_document_storage.sql` adds `storage_connections`,
`storage_oauth_states`, `documents`, `document_uploads`,
`storage_reconciliation_runs`, and the administrator-only `storage.manage`
permission. See [ADR 0006](../adr/0006-provider-neutral-document-storage.md).

- `storage_connections` holds at most one row (singleton index): provider type,
  status (`not_connected`, `healthy`, `reconnect_required`, `unavailable`), a
  code-only health reason, external drive and app-root folder IDs, an account
  label, and the AES-256-GCM `token_ciphertext` with its `token_key_version`.
  Check constraints keep the ciphertext and key version together, require a
  token while connected, and forbid one once disconnected. Disconnecting wipes
  the token and keeps the row.
- `storage_oauth_states` stores only the SHA-256 digest of each consent state,
  the encrypted PKCE verifier, the starting administrator, and a ten-minute
  expiry. A state is consumed once.
- `documents` keep the provider-neutral reference (`provider_type`,
  `external_item_id`, plus drive, parent, and ETag for reconciliation), file
  name, allowlisted content type, size, document type, and links to the
  client, optional case, and optional checklist item. Paths are never stored.
  A trigger forbids deletes, changes to the client, storage reference, or
  upload facts, and links to a case of another client or an item of another
  case. `verification_state` is `pending`, `verified`, `rejected`, or
  `missing_provider`; `provider_state` is `present`, `missing`, or `moved`.
  `deleted_at`/`deleted_by` mark a soft delete; default lists exclude them.
  Edits use `version` with `If-Match`.
- Storage paths follow ADR 0011 (TD-411): `clients/<client code>/<tax
  year>/<case code>/<file name>` for case documents and billing PDFs, and
  `clients/<client code>/general/<file name>` without a case. A name already
  taken in the folder is resolved by the provider (`name 1.pdf`); the record
  keeps the uploaded file name. Objects stored before TD-411 keep their
  ID-based paths and are still reached by item ID.
- `document_uploads` track a resumable upload: the pre-assigned document ID
  (the ID the completed document will have), the encrypted provider session handle, the
  next byte offset, and the state (`active`, `completed`, `cancelled`,
  `expired`, `failed`). `(created_by, request_id)` is unique so a retried create
  returns the same upload, and `documents.upload_id` is unique so completing an
  upload twice yields one document.
- `storage_reconciliation_runs` are append-only (trigger) and record counts of
  checked, present, missing, moved, and recovered documents, the connection
  status, and the recommended next action.
- A required checklist item with a document type is satisfied only by a
  linked, non-deleted, `verified` document.
- Storage and document audit events (`storage.*`, `document.*`) record
  document type, content type, size, and client/case codes. They never record
  tokens, upload URLs, provider responses, or document contents.

Migration `0008_billing_and_payments.sql` adds invoices, line items, payments,
reversals, billing PDFs, gapless number counters, and idempotency keys, plus the
`billing.payments.reverse` permission (administrator and manager). See
[ADR 0007](../adr/0007-billing-integrity-and-idempotency.md).

- `number_sequences` holds one counter row per `invoice` and `receipt`. A
  number is drawn by an `UPDATE … RETURNING` in the allocating transaction, so
  the row lock queues callers and a rollback leaves no gap.
- `idempotency_keys` is unique on `(actor_user_id, scope, key)` and stores a
  SHA-256 `request_hash` and the stored `response`. A key reused for another
  request is detected by the hash.
- `invoices` carry `client_id`, an optional `case_id` (a trigger requires the
  case to belong to the client), `currency` (`PKR`), `status`
  (`draft`/`finalized`/`void`), a unique `invoice_number` (null while a draft),
  `issue_date`/`due_date`, and bigint minor-unit `subtotal`, `discount`,
  `total`, `paid`, and `outstanding` columns. Checks enforce
  `total = subtotal − discount`, `discount ≤ subtotal`,
  `outstanding = total − paid`, `0 ≤ paid ≤ total`, a payment status that
  matches the amounts, paired finalize and void columns, a positive total once
  finalized, and `paid = 0` once void. `pdf_state`
  (`none`/`pending`/`ready`/`failed`) and `pdf_document_id` track the PDF.
  A trigger makes a finalized invoice's number, dates, amounts, and notes
  immutable, makes `void` terminal, and forbids every delete.
- `invoice_items` are unique on `(invoice_id, position)` with
  `line_total = quantity × unit_amount`; a trigger rejects any insert, update,
  or delete once the invoice is not a draft.
- `payments` carry a unique `receipt_number`, a positive amount, method
  (`cash`, `bank_transfer`, `cheque`, `card`, `other`), received date,
  reference, recorder, and a receipt PDF state. A trigger allows inserts only
  against a finalized invoice, makes every column immutable except the receipt
  PDF columns, and forbids deletes.
- `payment_reversals` are append-only (trigger) and linked to one payment and
  its invoice; each carries a required reason. The service rejects a reversal
  above the payment's unreversed amount under the invoice row lock.
- `billing_documents` are append-only references to stored invoice and receipt
  PDFs (`provider_type`, `external_item_id`, never a path). They are separate
  from `documents`, so billing PDFs never appear in document lists, checklists,
  or reconciliation.
- Invoice and payment audit events (`billing.*`) record the invoice or receipt
  number, client and case codes, amount, and currency. They never record names,
  identifiers, or document contents.

## Firm settings and reporting (Epic 6)

Migration `0009_dashboard_and_operations.sql` adds no new tables. It moves
ordinary business choices out of deployment configuration:

- `firm_settings` gains `currency` (`PKR` only; invoices are PKR-only),
  `invoice_prefix` and `receipt_prefix` (2–6 capital letters), `due_soon_days`
  (1–60), and `document_max_upload_bytes` (1–250 MiB, an `integer`). Every range
  is a database `CHECK` as well as a Zod rule, and each change is one audited
  `firm.settings_updated` event carrying the changed field names and their old
  and new values.
- A new prefix applies to numbers issued from then on. `invoices.invoice_number`
  and `payments.receipt_number` checks are relaxed from `INV-`/`RCP-` to
  `^[A-Z]{2,6}-[0-9]{5,}$`; issued numbers are never rewritten and the
  immutability triggers are unchanged. The counters stay gapless.
- `DOCUMENT_MAX_UPLOAD_BYTES` remains a deployment ceiling: the effective upload
  limit is the lower of it and the firm setting.
- Indexes serve the audit explorer (`action`, `request_id`; the actor and entity
  indexes already existed) and the billing report (`invoices.issue_date` for
  finalized invoices, `payments.received_on`).

Dashboards and reports are read models over existing tables:

- Case counts, lists, workload rows, and the case report all use one predicate
  (`matchesCaseFilter` and its SQL translation `caseFilterSql`), extended with a
  status-kind filter, a due-date range, `checklist=gaps|awaiting_review`, and the
  report-only `active` and `any` views. An integration test checks the SQL
  against the reference predicate.
- Billing totals sum the persisted `invoices.total/outstanding_minor` (written by
  the same totals calculator as invoice detail) and `payments`/`payment_reversals`
  rows. "Outstanding" is a finalized invoice with a balance; "overdue" adds a due
  date before today. Reversals are placed on a day in the firm timezone.
- Audit search filters `audit_events` by actor, firm-calendar day range, action
  (exact or `prefix.*`), entity type and ID, and request ID, newest first with a
  cursor. Metadata is masked before display (secrets, hashes, and identifier-like
  values become `[masked]`).

### Firm logo (TD-512)

Migration `0013_firm_logo.sql` adds `firm_logos`, at most one row keyed by
`firm_settings_id` ([ADR 0012](../adr/0012-invoice-branding-and-sharing.md)):

- `content_type` is `image/png` or `image/jpeg`, `byte_size` is 1–524,288, and
  `sha256` is lowercase hex. Database checks require `byte_size` to equal
  `octet_length(bytes)` and `sha256` to equal the digest of `bytes`, so the
  digest in the audit trail always identifies the stored image.
- The API takes the type from the file signature, rejects images over 2000
  pixels a side before decoding, decodes the whole image (pdf-lib for PNG,
  `jpeg-js` in strict mode for JPEG), and requires it to embed in a PDF.
- Uploading, replacing, or removing the logo bumps `firm_settings.version`
  (so `If-Match` covers it) and appends `firm.logo_updated` or
  `firm.logo_removed` with type, size, and digest, never the bytes. The audit
  explorer masks the 64-character digest like any long opaque value, so each
  event also carries a 12-character `imageFingerprint` that it shows.
- `FirmSettings.logo` describes the current logo (or `null`); the image is
  `GET /api/v1/firm/logo`. The repository moves bytes as hex
  (`decode`/`encode`) so no driver binary handling is involved.
- Invoice and receipt PDFs read the logo when they are generated. Stored PDFs
  are never regenerated, so an existing PDF keeps the logo it was made with.

## Data import (Epic 7)

Migration `0010_data_import.sql` adds `import_batches`, `import_batch_rows`,
the `import_batch_code_seq` sequence, and the administrator-only
`imports.manage` permission. See
[ADR 0009](../adr/0009-data-import-and-independent-backups.md) and the
[data import guide](../guides/data-import.md).

- `import_batches` hold one uploaded file's facts (`batch_code` `IMP-00001`,
  kind, template ID, file name, size ≤ 2 MiB, row count ≤ 5,000, SHA-256
  `source_checksum`), the plan counts (`plan_create`, `plan_update`,
  `plan_skip`, `plan_review`, `plan_error`; they sum to the row count; decided
  reviews count as create or skip), the opening-balance `source_amount_minor`,
  and the status `validated` → `committing` → `committed`, or `blocked` /
  `discarded`. A partial unique index allows one non-discarded batch per
  checksum. Committing needs `plan_error = 0` and `plan_review = 0`, and sets
  an immutable `commit_idempotency_key`. A trigger forbids deletes, changes to
  the file facts, and any change once committed or discarded.
- `import_batch_rows` hold one row's plan (`action` create/update/skip/review/
  error, `reason_code`, `errors` as `{column, code, message}` with fixed
  messages, the matched record), its decision (`decision`, `decision_reason`
  10–500 characters, `decided_by`, `decided_at`, only on review rows), and its
  outcome (`created`/`updated`/`skipped`/`failed`, `outcome_code`, and the
  linked `entity_type`, `entity_id`, `entity_code`). Rows store no cell values
  and never a plaintext identifier. A partial unique index on
  `(kind, external_ref)` for `outcome = 'created'` allows one created record
  per source reference. A trigger forbids deletes and any change once a row
  has an outcome (permanent lineage).
- Imported records are ordinary clients, cases, and finalized invoices; their
  creation audit events carry `importBatch` and `importRow`. Opening-balance
  invoices are created as drafts and finalized in the same transaction with a
  number from the invoice counter; an imported case at a later status has its
  initial status and the imported status in its history.
- Import audit events (`import.validated`, `import.revalidated`,
  `import.row_decided`, `import.discarded`, `import.commit_started`,
  `import.committed`, `import.exceptions_exported`) record batch codes, counts,
  row numbers, decisions and their reasons, and matched record codes.

## Basic bookkeeping (Epic 9)

Migration `0017_basic_bookkeeping.sql`. The firm's own books: single entry, cash
basis, PKR, integer minor units. Invoice income is **not** copied; reports read
`payments` and `payment_reversals` by received date.

- `bookkeeping_settings`: singleton row with `fiscal_year_start_month` (default 7)
  and `locked_through` (date, nullable), plus `version`. Kept separate from firm
  settings so the books can change without touching invoicing settings (ADR 0015).
- `bookkeeping_categories`: `kind` (`expense` or `income`), `name`, `state`
  (`active` or `archived`), `version`. Unique on `(kind, lower(name))`. A trigger
  refuses deletes. 14 starter rows are seeded.
- `bookkeeping_entries`: `kind`, `status` (`draft` or `posted`), `entry_date`,
  `category_id`, `counterparty`, `method`, `amount_minor` (> 0), optional
  `client_id` and `case_id`, `reimbursable` (expenses only), `reverses_entry_id`,
  `reversal_reason`, posting actor and time, `version`. A trigger makes posted rows
  immutable and undeletable and rejects a reversal of a reversal; a unique index on
  `reverses_entry_id` allows one reversal per entry.
- `bookkeeping_receipts`: append-only rows linking an entry to a provider-neutral
  document identifier, with file name, type, and size. Never edited or deleted.

Permissions `bookkeeping.read`, `.manage`, `.reverse` are seeded by the same
migration. Audit actions are `bookkeeping.*` (category, entry, receipt, period,
report export).

## Recurring sales tax returns (Epic 10)

Migration `0018_recurring_sales_tax_returns.sql` (ADR 0016). Monthly tax periods
on cases, sales tax registration on clients, and the monthly job that opens each
registered client's return case.

- `service_types.filing_frequency` (`annual` default, or `monthly`) and
  `monthly_due_day` (1–28, set exactly when monthly). A trigger refuses a
  frequency change once the service has any case. STR Original (`…030021`), STR
  Revised (`…030022`), and PSTR (`…030035`) are monthly with due day 18; STR
  Original and PSTR block duplicates, STR Revised warns.
- `tax_cases.tax_period` (a date on the 1st of a month; `YYYY-MM` on the wire) and
  `opened_automatically`. An insert trigger requires a period exactly when the
  service is monthly and checks that `tax_year` is the July–June year containing
  it (November 2026 is tax year 2027). An update trigger makes both columns
  immutable. An automatic case has a period and no `created_by`.
- `tax_cases_automatic_period_key`: unique on `(client_id, service_type_id,
  tax_period)` where `opened_automatically`, so repeated or concurrent job runs
  open one case. `tax_cases_period_idx` serves duplicate checks and the cases-page
  period filter.
- `clients.registered_for_gst` / `gst_registered_since` and
  `registered_for_pst` / `pst_registered_since`. A check keeps each flag and its
  date together; the date is when the flag was last turned on.
- `sales_tax_settings`: singleton row with `gst_service_type_id`,
  `pst_service_type_id`, `updated_by`, `updated_at`, and `version` for `If-Match`.
  Seeded with STR Original and PSTR when they exist.
- `sales_tax_job_runs`: append-only, one row per finished run: `trigger`
  (`schedule` or `manual`), `tax_period`, `status` (`succeeded` or `failed`),
  start and finish times, created/skipped/failed counts, `details` (registration,
  outcome, and client/case IDs and codes only), `requested_by` (set exactly for
  manual runs), and `request_id`.
- `import_batches.template_id` also accepts `clients.v2` and `cases.v2`.

The period rules live in `packages/shared/src/tax-period.ts`: the period a date
covers (the previous month), its opening date (the 1st of the next month), the
tax year, and the due date (the due day of the month after the period). The
API, web app, import planner, and job all use them. Audit actions are
`sales_tax.mapping_updated` and `sales_tax_job.run_requested`, `.run_completed`,
`.run_failed`; automatic cases write `case.created` with `source: "monthly_job"`.

## Integrity rules

- Tax identifiers use encrypted ciphertext for display and an HMAC blind index for exact duplicate detection.
- Client groups are one level deep: a group head has no parent, and a member has no members.
- A case retains a snapshot of its selected workflow and checklist template version.
- Status history is append-only.
- A monthly case's period and tax year never change, and the job opens at most one case per client, service, and period.
- Draft invoices may change; final invoices, payments, and reversals cannot be edited or deleted.
- A payment reversal references one original payment and may not exceed that payment's unreversed amount.
- Invoice balance is derived and updated atomically within the transaction that changes financial entries.
- Documents store provider-neutral external identifiers, metadata, verification state, and linkage to client/case/checklist item; file bytes never enter PostgreSQL.
- Posted bookkeeping entries, reversals, and receipts cannot be edited or deleted; a posted entry is corrected by one linked reversal, which counts in the period it is posted.
- Audit events exclude raw credentials, refresh tokens, and unmasked national identifiers.
