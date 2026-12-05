---
title: TaxDesk implementation backlog
status: accepted
version: 1.0
owners: [product, engineering]
last_reviewed: 2026-11-20
related:
  - roadmap.md
  - definition-of-done.md
  - status.md
---

# TaxDesk implementation backlog

Implement in this order. Story points are relative sizing for one experienced engineer; they are planning inputs, not elapsed-time promises.

| Sprint | Stories | Points | Dependencies | Unlocks |
| --- | --- | ---: | --- | --- |
| 1 | TD-001–TD-006 | 20 | — | All product work; document-provider decision |
| 2 | TD-101–TD-106 | 20 | TD-001–TD-004 | Role- and permission-based secure access |
| 3 | TD-107–TD-111 | 19 | Sprint 2 | User lifecycle, MFA, permissions, protected routes |
| 4 | TD-201–TD-206 | 21 | Sprint 3 | Cases, documents, billing, imports |
| 5 | TD-301–TD-305 | 20 | Sprint 4 | Configurable case workflow |
| 6 | TD-306–TD-310 | 19 | Sprint 5 | Operational case execution and dashboard inputs |
| 7 | TD-401–TD-405 | 18 | TD-005, Sprint 3 | Provider-neutral document domain |
| 8 | TD-406–TD-410 | 20 | Sprint 7, Sprint 6 | Full document workflow |
| 9 | TD-501–TD-505 | 20 | Sprint 3, Sprint 6 | Finalized invoices and invoice documents |
| 10 | TD-506–TD-510 | 19 | Sprint 9 | Payments, receipts, balance reporting |
| 11 | TD-601–TD-605 | 20 | Sprints 4–10 | Operational dashboard and reports |
| 12 | TD-701–TD-705 | 19 | Sprints 4–11 | Safe data import |
| 13 | TD-706–TD-710 | 18 | Sprint 12 | Production release candidate |
| 14 | TD-801–TD-805 | 19 | Sprint 13 | Production launch |

TD-007 (web UI foundation and design system, 5 points) was added to Epic 0 after Sprint 1 planning. It is unscheduled and awaits Sprint Review; see the Epic 0 PRD.

TD-008–TD-014 (self-hosted distribution, 27 points) were added to Epic 0 on 2026-11-20 by [ADR 0018](../adr/0018-self-hosted-distributable-deployment.md). They replace Cloudflare hosting with a per-firm Node.js and PostgreSQL install, are delivered in order, and must finish before Sprint 14 (Epic 8). They are unscheduled; see the Epic 0 PRD. TD-015 (least privilege on installs, 3 points) was added on 2026-12-05 from the Epic 0 audit.

TD-806 (in-app staff help, 3 points) was added to Epic 8 on 2026-11-18. It ships the TD-805 staff guides at `/help/` inside the web app and is unscheduled; see the Epic 8 PRD.

TD-207 (client groups, 5 points, Epic 2) and TD-511 (combined group invoices, 5 points, Epic 5) were added on 2026-11-21 after staging feedback. Both are unscheduled; TD-511 depends on TD-207. See the Epic 2 and Epic 5 PRDs and ADR 0010.

TD-411 (browsable OneDrive folder layout, 3 points, Epic 4) was added on 2026-11-22 after staging feedback that staff read documents directly in OneDrive. It is unscheduled and should ship before the first real OneDrive connection; see the Epic 4 PRD and ADR 0011.

TD-512 (firm logo on invoices and receipts, 3 points, Epic 5) and TD-513 (share an invoice from the app, 3 points, Epic 5) were added on 2026-11-22 after the firm's representative tested staging. Both are unscheduled and independent of each other; see the Epic 5 PRD.

TD-311 (service categories and service-owned workflows, 5 points, Epic 3) was added on 2026-11-24. Each service gets a required category and a required workflow, and opening a case no longer asks for a workflow. It is unscheduled and assumes reset local and staging databases; see the Epic 3 PRD.

TD-208 (client types and AOP membership, 5 points, Epic 2) was added on 2026-12-03. It replaces the `business` client type with AOP and Company and lets an AOP list its individual client members. It is unscheduled and assumes local and staging hold no clients; see the Epic 2 PRD and ADR 0014.

TD-209 (client onboarding details and closing a client, 3 points, Epic 2) was added on 2026-12-04. It records an onboarding date and remarks when a client is onboarded, and lets staff close a client (the firm no longer manages it) with a closing date and remarks, reusing the archive state. It is unscheduled; see the Epic 2 PRD and ADR 0017.

## Engineering build order

Within every story, build in this order unless the PRD says otherwise:

`shared schemas/types → domain service → repository/migration → API → web feature → tests → documentation`

Domain services own business rules. Route handlers coordinate request validation, authorization, idempotency, and responses. React components never calculate financial balances, enforce workflow transitions, or decide permissions.

## Dependency rules

- Do not begin case, document, billing, or import work before authorization is passing automated tests.
- Do not begin production OneDrive work before TD-005 records a successful Personal-account proof of concept.
- Do not expose a document upload, invoice finalization, payment, or import commit route without idempotency coverage.
- Do not load real client data before TD-709 restore rehearsal and TD-710 security review pass.
- Do not install TaxDesk for a firm before TD-008–TD-014 pass and TD-015 have passed, and the Product Owner has decided on point-in-time recovery (ADR 0018).

Epic 9 (basic bookkeeping, TD-901–TD-910, 35 points) was added on 2026-12-04. It is unscheduled and was approved by the Product Owner on 2026-12-04; it is implemented locally (see `status.md`). See the Epic 9 PRD.

Epic 10 (recurring sales tax returns, TD-1001–TD-1010, 32 points) was added on 2026-12-04. It is unscheduled and was approved by the Product Owner on 2026-12-04, with ADR 0016 accepted. See the Epic 10 PRD.
