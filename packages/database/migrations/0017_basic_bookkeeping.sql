-- TaxDesk migration 0017: basic bookkeeping (Epic 9, ADR 0015).
--
-- Adds the firm's own books: a flat category list, draft/posted entries
-- (expenses and other income), linked reversals, receipt references, and a
-- singleton settings row (fiscal-year start and "lock books through" date).
-- Money is a bigint count of minor units in the firm currency (PKR).
--
-- Invariants enforced here as well as in the API:
--   * a posted entry never changes and is never deleted; only drafts can be
--     edited, posted (draft -> posted), or deleted;
--   * a reversal is a new posted entry that links to the entry it corrects,
--     repeats its kind, category, amount and method, and is dated on or after it;
--   * an entry is reversed at most once, and a reversal is never reversed;
--   * categories are never deleted, and a name is unique per kind ignoring case;
--   * receipt references are append-only.
--
-- Never edit this file after it has been applied anywhere. Add a compensating
-- forward migration instead.

INSERT INTO permissions (id, key, description, created_at, updated_at, version)
VALUES
  (gen_random_uuid(), 'bookkeeping.read', 'View the firm''s books and bookkeeping reports.', now(), now(), 1),
  (gen_random_uuid(), 'bookkeeping.manage', 'Draft and post expenses and other income, and manage categories.', now(), now(), 1),
  (gen_random_uuid(), 'bookkeeping.reverse', 'Reverse a posted bookkeeping entry with a correction entry.', now(), now(), 1)
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r
JOIN permissions p ON p.key = ANY (ARRAY['bookkeeping.read', 'bookkeeping.manage', 'bookkeeping.reverse']::text[])
WHERE r.key = 'administrator'
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r
JOIN permissions p ON p.key = ANY (ARRAY['bookkeeping.read', 'bookkeeping.reverse']::text[])
WHERE r.key = 'manager'
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r
JOIN permissions p ON p.key = ANY (ARRAY['bookkeeping.read', 'bookkeeping.manage']::text[])
WHERE r.key = 'billing'
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Settings (TD-907)
-- ---------------------------------------------------------------------------

CREATE TABLE bookkeeping_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  fiscal_year_start_month integer NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  locked_through date,
  updated_by uuid REFERENCES users (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0)
);

INSERT INTO bookkeeping_settings (singleton) VALUES (true);

-- ---------------------------------------------------------------------------
-- Categories (TD-902)
-- ---------------------------------------------------------------------------

CREATE TABLE bookkeeping_categories (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('expense', 'income')),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  archived_at timestamptz,
  created_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  version integer NOT NULL CHECK (version > 0)
);

CREATE UNIQUE INDEX bookkeeping_categories_name_key ON bookkeeping_categories (kind, lower(name));

CREATE FUNCTION taxdesk_guard_bookkeeping_category() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'bookkeeping categories are never deleted; archive them instead'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.kind <> OLD.kind THEN
    RAISE EXCEPTION 'a bookkeeping category''s kind never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bookkeeping_categories_guard
  BEFORE UPDATE OR DELETE ON bookkeeping_categories
  FOR EACH ROW EXECUTE FUNCTION taxdesk_guard_bookkeeping_category();

INSERT INTO bookkeeping_categories (id, kind, name, created_by, created_at, updated_at, version) VALUES
  ('019ab3f1-0000-7000-8000-000000020001', 'expense', 'Rent', NULL, now(), now(), 1),
  ('019ab3f1-0000-7000-8000-000000020002', 'expense', 'Salaries', NULL, now(), now(), 1),
  ('019ab3f1-0000-7000-8000-000000020003', 'expense', 'Utilities', NULL, now(), now(), 1),
  ('019ab3f1-0000-7000-8000-000000020004', 'expense', 'Software and subscriptions', NULL, now(), now(), 1),
  ('019ab3f1-0000-7000-8000-000000020005', 'expense', 'Government fees', NULL, now(), now(), 1),
  ('019ab3f1-0000-7000-8000-000000020006', 'expense', 'Bank charges', NULL, now(), now(), 1),
  ('019ab3f1-0000-7000-8000-000000020007', 'expense', 'Office supplies', NULL, now(), now(), 1),
  ('019ab3f1-0000-7000-8000-000000020008', 'expense', 'Travel and conveyance', NULL, now(), now(), 1),
  ('019ab3f1-0000-7000-8000-000000020009', 'expense', 'Professional fees', NULL, now(), now(), 1),
  ('019ab3f1-0000-7000-8000-000000020010', 'expense', 'Other expenses', NULL, now(), now(), 1),
  ('019ab3f1-0000-7000-8000-000000020101', 'income', 'Consultation', NULL, now(), now(), 1),
  ('019ab3f1-0000-7000-8000-000000020102', 'income', 'Commission', NULL, now(), now(), 1),
  ('019ab3f1-0000-7000-8000-000000020103', 'income', 'Interest', NULL, now(), now(), 1),
  ('019ab3f1-0000-7000-8000-000000020104', 'income', 'Other income', NULL, now(), now(), 1);

-- ---------------------------------------------------------------------------
-- Entries (TD-903, TD-905, TD-906)
-- ---------------------------------------------------------------------------

CREATE TABLE bookkeeping_entries (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('expense', 'income')),
  status text NOT NULL CHECK (status IN ('draft', 'posted')),
  entry_date date NOT NULL,
  category_id uuid NOT NULL REFERENCES bookkeeping_categories (id),
  counterparty text NOT NULL CHECK (length(btrim(counterparty)) BETWEEN 1 AND 160),
  method text NOT NULL CHECK (method IN ('cash', 'bank_transfer', 'cheque', 'card', 'other')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 500),
  client_id uuid REFERENCES clients (id),
  case_id uuid REFERENCES tax_cases (id),
  reimbursable boolean NOT NULL DEFAULT false,
  reverses_entry_id uuid REFERENCES bookkeeping_entries (id),
  reversal_reason text CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 1 AND 500),
  created_by uuid NOT NULL REFERENCES users (id),
  posted_at timestamptz,
  posted_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  CONSTRAINT bookkeeping_entries_posted_parts CHECK (
    (status = 'posted') = (posted_at IS NOT NULL AND posted_by IS NOT NULL)
  ),
  CONSTRAINT bookkeeping_entries_reversal_parts CHECK (
    (reverses_entry_id IS NULL) = (reversal_reason IS NULL)
  ),
  CONSTRAINT bookkeeping_entries_reversal_is_posted CHECK (
    reverses_entry_id IS NULL OR status = 'posted'
  ),
  CONSTRAINT bookkeeping_entries_reimbursable_expense CHECK (
    NOT reimbursable OR kind = 'expense'
  ),
  CONSTRAINT bookkeeping_entries_case_needs_client CHECK (case_id IS NULL OR client_id IS NOT NULL)
);

-- One reversal per entry, enforced by the database for concurrent attempts.
CREATE UNIQUE INDEX bookkeeping_entries_one_reversal_key ON bookkeeping_entries (reverses_entry_id)
  WHERE reverses_entry_id IS NOT NULL;

CREATE INDEX bookkeeping_entries_date_idx ON bookkeeping_entries (entry_date, id);
CREATE INDEX bookkeeping_entries_list_idx ON bookkeeping_entries (created_at DESC, id DESC);
CREATE INDEX bookkeeping_entries_category_idx ON bookkeeping_entries (category_id);
CREATE INDEX bookkeeping_entries_client_idx ON bookkeeping_entries (client_id) WHERE client_id IS NOT NULL;

CREATE FUNCTION taxdesk_guard_bookkeeping_entry() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  original bookkeeping_entries%ROWTYPE;
  category_kind text;
  case_client uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'posted bookkeeping entries are never deleted; reverse them instead'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.status <> 'draft' THEN
    RAISE EXCEPTION 'posted bookkeeping entries are immutable; reverse them instead'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF TG_OP = 'UPDATE' AND (NEW.kind <> OLD.kind OR NEW.reverses_entry_id IS NOT NULL) THEN
    RAISE EXCEPTION 'an entry''s kind and reversal link never change'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT kind INTO category_kind FROM bookkeeping_categories WHERE id = NEW.category_id;
  IF category_kind IS DISTINCT FROM NEW.kind THEN
    RAISE EXCEPTION 'an entry''s category must be of the same kind'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.case_id IS NOT NULL THEN
    SELECT client_id INTO case_client FROM tax_cases WHERE id = NEW.case_id;
    IF case_client IS DISTINCT FROM NEW.client_id THEN
      RAISE EXCEPTION 'an entry''s case must belong to its client'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF TG_OP = 'INSERT' AND NEW.reverses_entry_id IS NOT NULL THEN
    SELECT * INTO original FROM bookkeeping_entries WHERE id = NEW.reverses_entry_id;
    IF original.id IS NULL OR original.status <> 'posted' THEN
      RAISE EXCEPTION 'only a posted entry can be reversed'
        USING ERRCODE = 'check_violation';
    END IF;
    IF original.reverses_entry_id IS NOT NULL THEN
      RAISE EXCEPTION 'a reversal cannot be reversed'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.kind <> original.kind
       OR NEW.category_id <> original.category_id
       OR NEW.amount_minor <> original.amount_minor
       OR NEW.method <> original.method THEN
      RAISE EXCEPTION 'a reversal must repeat the entry it corrects'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.entry_date < original.entry_date THEN
      RAISE EXCEPTION 'a reversal cannot be dated before the entry it corrects'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER bookkeeping_entries_guard
  BEFORE INSERT OR UPDATE OR DELETE ON bookkeeping_entries
  FOR EACH ROW EXECUTE FUNCTION taxdesk_guard_bookkeeping_entry();

-- ---------------------------------------------------------------------------
-- Receipts (TD-904)
-- ---------------------------------------------------------------------------

-- References to receipt files in document storage. Only the provider's external
-- item ID is stored, never a path, exactly as for billing PDFs (ADR 0006).
CREATE TABLE bookkeeping_receipts (
  id uuid PRIMARY KEY,
  entry_id uuid NOT NULL REFERENCES bookkeeping_entries (id),
  provider_type text NOT NULL CHECK (provider_type IN ('onedrive', 'fake')),
  external_item_id text NOT NULL CHECK (length(external_item_id) BETWEEN 1 AND 512),
  external_drive_id text CHECK (external_drive_id IS NULL OR length(external_drive_id) <= 512),
  file_name text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 180),
  content_type text NOT NULL CHECK (content_type IN ('application/pdf', 'image/jpeg', 'image/png')),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  uploaded_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL,
  CONSTRAINT bookkeeping_receipts_external_item_key UNIQUE (provider_type, external_item_id)
);

CREATE INDEX bookkeeping_receipts_entry_idx ON bookkeeping_receipts (entry_id, created_at);

CREATE TRIGGER bookkeeping_receipts_append_only
  BEFORE UPDATE OR DELETE ON bookkeeping_receipts
  FOR EACH ROW EXECUTE FUNCTION taxdesk_reject_append_only_mutation();
