---
title: TaxDesk architecture decision records
status: accepted
version: 1.0
last_reviewed: 2026-11-20
---

# Architecture decision records

ADRs preserve decisions that are expensive to reverse. Once accepted, do not rewrite an ADR; create a later ADR that supersedes it.

The currently accepted decisions are documented in [the implementation plan](../taxdesk-implementation-plan.md): React on Cloudflare Pages, Hono on Cloudflare Workers with Hyperdrive and separate managed PostgreSQL databases for development, staging, and production, one firm per deployment, custom application login with MFA, and a provider-neutral document interface with OneDrive first.

[ADR 0018](0018-self-hosted-distributable-deployment.md) proposes replacing the Cloudflare hosting choices with a self-hosted Node.js and PostgreSQL install per firm. Until it is accepted, the plan above remains the accepted record.

When implementation begins, create separate ADRs for decisions that change cost, data isolation, security posture, or public contracts.

## Index

| ADR | Title | Status |
| --- | --- | --- |
| [0001](0001-custom-identity-sessions-and-mfa.md) | Custom identity, opaque sessions, mandatory TOTP MFA, and declared route policies | accepted (sign-in identifier superseded by 0002) |
| [0002](0002-username-sign-in.md) | Sign in with a permanent username instead of an email | accepted |
| [0003](0003-ui-foundation.md) | shadcn/ui on Base UI and Tailwind CSS as the web UI foundation | accepted |
| [0004](0004-client-identifier-protection-and-visibility.md) | Client identifier protection and assignment-scoped client visibility | proposed |
| [0005](0005-case-workflow-integrity-and-authorization.md) | Tax-case workflow integrity and case authorization | proposed |
| [0006](0006-provider-neutral-document-storage.md) | Provider-neutral document storage through the Worker | proposed (storage layout superseded by 0011) |
| [0007](0007-billing-integrity-and-idempotency.md) | Billing integrity, idempotency, and decoupled PDFs | proposed |
| [0008](0008-dashboard-reports-and-firm-settings.md) | Reconciled dashboards, permissioned reports, and firm settings | proposed |
| [0009](0009-data-import-and-independent-backups.md) | Retry-safe CSV import and independent encrypted backups | proposed |
| [0010](0010-client-groups-and-combined-invoices.md) | Client groups and combined group invoices | proposed |
| [0011](0011-browsable-onedrive-folder-layout.md) | Browsable OneDrive folder layout | proposed |
| [0012](0012-invoice-branding-and-sharing.md) | Firm logo on billing PDFs and sharing invoices from the device | proposed |
| [0013](0013-service-categories-and-service-owned-workflows.md) | Service categories and service-owned workflows | proposed |
| [0014](0014-client-types-and-aop-membership.md) | Client types and AOP membership | proposed |
| [0015](0015-basic-bookkeeping.md) | Basic bookkeeping | accepted |
| [0016](0016-monthly-tax-periods-and-recurring-cases.md) | Monthly tax periods and recurring cases | accepted |
| [0017](0017-client-onboarding-and-closing.md) | Client onboarding details and closing a client | proposed |
| [0018](0018-self-hosted-distributable-deployment.md) | Self-hosted distributable deployment on Node.js and PostgreSQL | proposed |
| [0019](0019-per-install-backups.md) | Independent backups run on each install (replaces decision 7 of 0009) | proposed |
| [0020](0020-least-privilege-on-installs.md) | Least privilege on installs: per-service settings and separate database roles | proposed |
