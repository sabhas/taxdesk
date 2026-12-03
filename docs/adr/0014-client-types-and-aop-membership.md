---
title: "ADR 0014: Client types and AOP membership"
status: proposed
version: 1.0
owners: [product, engineering]
last_reviewed: 2026-12-03
related:
  - ../product/prd/epic-02-client-management.md
  - ../technical/data-model.md
  - ./0004-client-identifier-protection-and-visibility.md
  - ./0009-data-import-and-independent-backups.md
  - ./0010-client-groups-and-combined-invoices.md
---

# ADR 0014: Client types and AOP membership

Status is `proposed` until the Product Owner accepts TD-208 in Sprint Review.

## Context

TaxDesk has two client types: `individual` (CNIC required, NTN optional) and
`business` (NTN required, never a CNIC). The firm files for three kinds of
taxpayer: individuals, associations of persons (AOPs, such as partnership
firms), and companies. These are filed and handled differently, so "business"
is too coarse. The firm also needs to record which of its individual clients
are members of which AOPs. One individual can be a member of several AOPs, and
an AOP has several members.

Client groups (ADR 0010) already link clients, but a client has at most one
parent and groups exist for billing. AOP membership is a many-to-many legal
relationship, so it cannot reuse the group link.

The local and staging databases hold no client data when this change ships, so
no existing `business` client needs to be reclassified.

## Decisions

1. **Three client types.** `client_type` is `individual`, `aop`, or `company`.
   The `business` value is removed from the shared contract, the database
   check, the CSV import template, and the web app. No legacy value is kept.
2. **No reclassification.** The migration that changes the check refuses to run
   while any `business` client exists, the same way TD-311's migration `0014`
   guards an empty service catalog. A reclassification feature was rejected
   because it would be used once, and there is no data to move.
3. **Identifiers by type.** An individual needs a CNIC, and an NTN is optional.
   An AOP and a company each need an NTN and never carry a CNIC. The database
   check that a business has no CNIC becomes a check that only an individual
   may have one. No new registration numbers (such as a SECP incorporation
   number) are added. A client's type still cannot change after creation.
4. **AOP membership is its own many-to-many link.** A new `aop_members` table
   links an AOP client to an individual client, with a unique key on the pair.
   It is independent of `parent_client_id`. An individual may belong to any
   number of AOPs and may also be in a client group. A trigger is the database
   backstop that the AOP side is an `aop` and the member side is an
   `individual`.
5. **What a membership records.** Each link has an optional profit share as an
   integer in basis points (1 to 10000). There is no role label and there are
   no join or leave dates. Membership is the current state only. Changes are
   recorded in the audit log. When the shares entered do not total 10000, the
   AOP page warns and the save is still allowed, because members who are not
   clients of the firm are not recorded.
6. **No minimum, a maximum of 50.** An AOP may have zero or more linked members.
   The shared contract caps the list at 50.
7. **The AOP owns the list.** The member list is edited only from the AOP's edit
   form, as a full replacement inside the AOP's versioned (`If-Match`) update.
   Editing it needs `clients.manage` and `clients.read_all`. The second
   permission makes sure a full replacement can never silently remove members
   the editor cannot see. The individual's record and version do not change.
   One `client.aop_members_changed` audit event records the AOP's code and the
   added, removed, and re-shared member codes with their old and new shares.
   It records no names or identifiers.
8. **Membership is information only.** It grants no access and changes no
   billing. Visibility stays per client, as in ADR 0004. An AOP's member list
   and an individual's AOP list show only clients the user can see and never
   count hidden ones.
9. **Archive does not cascade.** Archiving an AOP or a member keeps the link,
   shown with an "Archived" badge. Restoring a client brings its links back
   unchanged. An archived individual cannot be newly added to an AOP.
10. **Out of scope.** Companies get no person links, such as directors or
    shareholders. Importing AOP members by CSV, finding an AOP by a member's
    name, limiting services by client type, and membership history by tax year
    are deferred. Client groups and combined invoices accept every type
    unchanged.

## Consequences

- One forward-only migration changes the `client_type` check and the identifier
  check, and adds `aop_members` with its trigger. It applies only to a database
  with no `business` clients.
- The client import template accepts `individual`, `aop`, and `company` and
  rejects `business`. The synthetic sample import produces all three types.
- The client list filters by the three types. AOP detail shows "Members", and
  individual detail shows "AOPs" (read-only, with links to each AOP).
- Labels: "Individual", "AOP (Association of Persons)" in the type selector and
  "AOP" elsewhere, and "Company".
- No new secrets are required.
