---
title: "ADR 0015: Basic bookkeeping"
status: accepted
version: 0.1
owners: [product, engineering]
last_reviewed: 2026-12-04
related:
  - ../product/prd/epic-09-bookkeeping.md
  - ./0006-provider-neutral-document-storage.md
  - ./0007-billing-integrity-and-idempotency.md
  - ./0008-dashboard-reports-and-firm-settings.md
---

# ADR 0015: Basic bookkeeping

Status is `accepted`: the Product Owner approved Epic 9 and this ADR on 2026-12-04.

## Context

The firm wants to track its own income and expenses. TaxDesk has client invoicing
and payments (ADR 0007) but nothing for the firm's costs or other income. The
implementation plan deferred a general ledger. A small firm needs a simple, trustworthy
record, not full accounting.

## Decisions

1. **The firm's own books only.** Client bookkeeping is a service the firm may sell
   through the existing catalog and is not modelled here.
2. **Single-entry, cash basis, PKR.** An entry has one gross amount in integer minor
   units. There is no chart of accounts with numbers, no double entry, no account
   balances, and no tax split.
3. **Invoice income is derived, not copied.** Reports read `payments` and
   `payment_reversals` directly by received date. A second copy would be a second
   source of truth that can drift. Manual "other income" lives in its own entries.
4. **Draft, post, reverse.** Drafts are editable. Posting makes an entry immutable
   and undeletable, enforced by database triggers as in ADR 0007. Corrections are
   one linked reversal, never an edit. A reversal is not itself reversible.
   Reversals count in the period they are posted, not backdated.
5. **Same person may post.** No maker-checker. Creating and posting are separate
   audited events with idempotency on posting.
6. **Flat categories.** Seeded, renamable, archive-only, never deleted.
7. **Pass-through costs.** An expense may link to a client and case and be flagged
   reimbursable. A report lists unbilled ones. Adding them to invoices is deferred.
8. **Receipts use the storage port.** A firm-level document type that needs no
   client, stored only by provider-neutral ID (ADR 0006).
9. **Periods.** The fiscal-year start is a firm setting defaulting to July. An
   administrator-only "lock books through" date blocks posting and reversing on or
   before it.
10. **Permissions.** New `bookkeeping.read`, `bookkeeping.manage`, and
    `bookkeeping.reverse`. They are separate from `billing.*` because the books
    show firm costs that billing staff may not otherwise see.

## Implementation notes (2026-12-04)

- The fiscal-year start and lock date live in a dedicated singleton table,
  `bookkeeping_settings`, not in firm settings. This keeps the books self-contained
  and lets the administrator-only lock use its own `If-Match` version. The decision
  text above said "firm setting"; the behavior is unchanged.

## Consequences

- Simple to build and audit, and it reuses existing patterns.
- No bank reconciliation or balances, so the books cannot prove a bank balance.
- Moving to double entry later needs a new ADR and a data migration.
- Migration `0017` adds tables and firm-setting columns. It is forward-only.
