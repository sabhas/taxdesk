---
title: "ADR 0013: Service categories and service-owned workflows"
status: proposed
version: 1.0
owners: [product, engineering]
last_reviewed: 2026-11-24
related:
  - ../product/prd/epic-03-tax-case-workflow.md
  - ../technical/data-model.md
  - ./0005-case-workflow-integrity-and-authorization.md
---

# ADR 0013: Service categories and service-owned workflows

Status is `proposed` until the Product Owner accepts TD-311 in Sprint Review.

## Context

Staff choose a service and then a workflow version when they open a case, even
though each service is meant to follow one process. A service's workflow was
only a suggestion (`default_workflow_template_id`, nullable), so a case could
follow a workflow that does not match its service. The firm also wants its
services grouped by practice area. The local and staging databases are reset
before this change ships, so no existing services or cases need a backfill.

## Decision

1. **Firm-managed categories.** A `service_categories` table holds the
   categories, seeded with Income Tax, Sales Tax, Sales Tax on Services, and
   Agri. Income Tax. Administrators and managers (`services.manage`) add,
   rename, reorder (`sort_order`), archive, and restore them; nothing is
   deleted. No new permission is added: categories are part of the service
   catalog, and anyone who can read the catalog can read them.
2. **Every service has exactly one category and one workflow template.** Both
   columns are `NOT NULL`. The template must have a published version, and an
   active service must sit in an active category. Archiving a category with
   active services is refused. The API checks this and locks the category row
   inside the write's transaction, and database triggers enforce it as well.
3. **The service owns the workflow; the case still snapshots it.** The case
   request no longer accepts a workflow version. The server uses the latest
   published version of the service's template and copies it into the case as
   before (ADR 0005). Publishing a new version, or pointing a service at another
   template, affects only cases opened afterwards. Case import follows the same
   rule.
4. **Cases do not store a category.** Category filters on the case list, case
   report, and workload report go through each case's service's *current*
   category. A category organizes the catalog. It is not a fact about the
   engagement, so moving a service moves its cases in these views.
5. **Forward-only migration.** Migration `0014` adds the table, renames and
   tightens the workflow column, and adds the category column. It refuses to run
   against a non-empty service catalog rather than guessing a category or
   workflow. Earlier migrations are untouched.

## Consequences

- `POST /api/v1/cases` and the case import no longer take a workflow version.
  `ServiceType` responses embed `category` (with its sort order) and a required
  `workflowTemplate` (with the version new cases will follow). The request
  field is `workflowTemplateId`, which replaces the nullable
  `defaultWorkflowTemplateId`.
- New endpoints are `/api/v1/service-categories` (list, create, read, `PATCH`
  with `If-Match`, archive, and restore). Each change is audited as
  `service_category.*`. A service's category or workflow change is audited with
  the previous and new IDs.
- Workflow template summaries list the services that use each template
  (`usedBy`), so administrators can see what a new version will affect.
- The case-import reason `SERVICE_WITHOUT_WORKFLOW` is removed, because it can
  no longer happen.
- A database that already holds services cannot apply `0014`. Reset it, or
  write a separate backfill migration, before upgrading.
- Not included: several categories per service, per-category reports, and a
  way to override the workflow when opening a single case.
