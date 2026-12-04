-- TaxDesk migration 0018: recurring sales tax returns (Epic 10, ADR 0016).
--
-- Adds monthly tax periods to cases, sales tax registration to clients, the
-- registration-to-service mapping, and the record of monthly job runs.
--
-- Invariants enforced here as well as in the API:
--   * a service is `annual` or `monthly`; a monthly service has a due day
--     (1-28) and an annual one has none;
--   * a service's filing frequency cannot change once it has cases;
--   * a case of a monthly service has a tax period (the first day of a month)
--     and its tax year is the July-June year containing that month; a case of
--     an annual service has no period; neither ever changes;
--   * the monthly job opens at most one case per client, service, and period
--     (unique index), whatever the number of concurrent runs;
--   * a client's registration flag and the time it was last turned on are
--     set together;
--   * job runs are append-only.
--
-- Never edit this file after it has been applied anywhere. Add a compensating
-- forward migration instead.

-- ---------------------------------------------------------------------------
-- Services: filing frequency and monthly due day (TD-1002)
-- ---------------------------------------------------------------------------

ALTER TABLE service_types
  ADD COLUMN filing_frequency text NOT NULL DEFAULT 'annual'
    CHECK (filing_frequency IN ('annual', 'monthly')),
  ADD COLUMN monthly_due_day integer CHECK (monthly_due_day BETWEEN 1 AND 28),
  ADD CONSTRAINT service_types_due_day_matches_frequency
    CHECK ((filing_frequency = 'monthly') = (monthly_due_day IS NOT NULL));

-- The firm's monthly returns, seeded by migration 0016 with fixed IDs. A row
-- that was never seeded (a same-named service already existed) is untouched.
-- STR Revised keeps `warn`: one period can be revised more than once.
UPDATE service_types
SET filing_frequency = 'monthly',
    monthly_due_day = 18,
    duplicate_case_policy = CASE
      WHEN id = '019ab3f0-0000-7000-8000-000000030022'::uuid THEN duplicate_case_policy
      ELSE 'block'
    END,
    updated_at = now(),
    version = version + 1
WHERE id IN (
  '019ab3f0-0000-7000-8000-000000030021'::uuid, -- Sales Tax - STR Original
  '019ab3f0-0000-7000-8000-000000030022'::uuid, -- Sales Tax - STR Revised
  '019ab3f0-0000-7000-8000-000000030035'::uuid  -- Sales Tax on Services - PSTR
);

CREATE FUNCTION taxdesk_guard_service_frequency_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.filing_frequency IS DISTINCT FROM OLD.filing_frequency
     AND EXISTS (SELECT 1 FROM tax_cases WHERE service_type_id = NEW.id) THEN
    RAISE EXCEPTION 'The filing frequency of a service with cases cannot change'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER service_types_frequency_guard
  BEFORE UPDATE OF filing_frequency ON service_types
  FOR EACH ROW EXECUTE FUNCTION taxdesk_guard_service_frequency_change();

-- ---------------------------------------------------------------------------
-- Cases: tax period (TD-1003, TD-1006)
-- ---------------------------------------------------------------------------

ALTER TABLE tax_cases
  ADD COLUMN tax_period date CHECK (EXTRACT(DAY FROM tax_period) = 1),
  ADD COLUMN opened_automatically boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT tax_cases_automatic_has_period
    CHECK (NOT opened_automatically OR (tax_period IS NOT NULL AND created_by IS NULL));

-- A case's service decides whether it has a period. The service row is
-- share-locked so a concurrent frequency change waits for this insert and
-- then sees the case.
CREATE FUNCTION taxdesk_check_case_tax_period() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  frequency text;
  period_tax_year integer;
BEGIN
  SELECT filing_frequency INTO frequency FROM service_types
  WHERE id = NEW.service_type_id FOR SHARE;
  IF frequency = 'monthly' THEN
    IF NEW.tax_period IS NULL THEN
      RAISE EXCEPTION 'A case of a monthly service needs a tax period'
        USING ERRCODE = 'check_violation';
    END IF;
    -- July-June: July 2026 to June 2027 is tax year 2027.
    period_tax_year := EXTRACT(YEAR FROM NEW.tax_period)::integer;
    IF EXTRACT(MONTH FROM NEW.tax_period) >= 7 THEN
      period_tax_year := period_tax_year + 1;
    END IF;
    IF NEW.tax_year <> period_tax_year THEN
      RAISE EXCEPTION 'A monthly case''s tax year must contain its tax period'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.tax_period IS NOT NULL THEN
    RAISE EXCEPTION 'A case of an annual service has no tax period'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tax_cases_tax_period_check
  BEFORE INSERT ON tax_cases
  FOR EACH ROW EXECUTE FUNCTION taxdesk_check_case_tax_period();

CREATE FUNCTION taxdesk_freeze_case_period() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tax_period IS DISTINCT FROM OLD.tax_period
     OR NEW.opened_automatically IS DISTINCT FROM OLD.opened_automatically THEN
    RAISE EXCEPTION 'A case''s tax period and origin are immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tax_cases_period_immutable
  BEFORE UPDATE ON tax_cases
  FOR EACH ROW EXECUTE FUNCTION taxdesk_freeze_case_period();

-- The job's idempotency: one automatic case per client, service, and period.
CREATE UNIQUE INDEX tax_cases_automatic_period_key
  ON tax_cases (client_id, service_type_id, tax_period)
  WHERE opened_automatically;

-- Period duplicate checks and the cases page period filter.
CREATE INDEX tax_cases_period_idx
  ON tax_cases (client_id, service_type_id, tax_period)
  WHERE tax_period IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Clients: sales tax registration (TD-1004)
-- ---------------------------------------------------------------------------

ALTER TABLE clients
  ADD COLUMN registered_for_gst boolean NOT NULL DEFAULT false,
  ADD COLUMN gst_registered_since timestamptz,
  ADD COLUMN registered_for_pst boolean NOT NULL DEFAULT false,
  ADD COLUMN pst_registered_since timestamptz,
  ADD CONSTRAINT clients_gst_since_matches
    CHECK (registered_for_gst = (gst_registered_since IS NOT NULL)),
  ADD CONSTRAINT clients_pst_since_matches
    CHECK (registered_for_pst = (pst_registered_since IS NOT NULL));

CREATE INDEX clients_gst_registered_idx ON clients (id)
  WHERE registered_for_gst AND deleted_at IS NULL;
CREATE INDEX clients_pst_registered_idx ON clients (id)
  WHERE registered_for_pst AND deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- Registration-to-service mapping (TD-1005)
-- ---------------------------------------------------------------------------

CREATE TABLE sales_tax_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  gst_service_type_id uuid REFERENCES service_types (id),
  pst_service_type_id uuid REFERENCES service_types (id),
  updated_by uuid REFERENCES users (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0)
);

INSERT INTO sales_tax_settings (singleton, gst_service_type_id, pst_service_type_id)
VALUES (
  true,
  (SELECT id FROM service_types WHERE id = '019ab3f0-0000-7000-8000-000000030021'::uuid),
  (SELECT id FROM service_types WHERE id = '019ab3f0-0000-7000-8000-000000030035'::uuid)
);

-- ---------------------------------------------------------------------------
-- Import templates, version 2 (TD-1008)
-- ---------------------------------------------------------------------------

-- Version 2 of the client and case templates adds the registration flags and
-- the tax period. Batches already validated against version 1 keep their ID.
ALTER TABLE import_batches DROP CONSTRAINT import_batches_template_id_check;
ALTER TABLE import_batches ADD CONSTRAINT import_batches_template_id_check
  CHECK (template_id IN (
    'clients.v1', 'cases.v1', 'opening_balances.v1', 'clients.v2', 'cases.v2'
  ));

-- ---------------------------------------------------------------------------
-- Monthly job runs (TD-1007)
-- ---------------------------------------------------------------------------

CREATE TABLE sales_tax_job_runs (
  id uuid PRIMARY KEY,
  trigger text NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  tax_period date NOT NULL CHECK (EXTRACT(DAY FROM tax_period) = 1),
  status text NOT NULL CHECK (status IN ('succeeded', 'failed')),
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL CHECK (finished_at >= started_at),
  created_count integer NOT NULL CHECK (created_count >= 0),
  skipped_count integer NOT NULL CHECK (skipped_count >= 0),
  failed_count integer NOT NULL CHECK (failed_count >= 0),
  -- Listed outcomes: registration, outcome, and client/case IDs and codes only.
  details jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(details) = 'array'),
  requested_by uuid REFERENCES users (id),
  request_id text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
  CONSTRAINT sales_tax_job_runs_manual_has_requester
    CHECK ((trigger = 'manual') = (requested_by IS NOT NULL)),
  CONSTRAINT sales_tax_job_runs_failed_status
    CHECK ((status = 'failed') = (failed_count > 0 OR details @> '[{"outcome":"run_failed"}]'::jsonb))
);

CREATE INDEX sales_tax_job_runs_recent_idx ON sales_tax_job_runs (started_at DESC, id DESC);
CREATE INDEX sales_tax_job_runs_succeeded_idx ON sales_tax_job_runs (finished_at DESC)
  WHERE status = 'succeeded';

CREATE TRIGGER sales_tax_job_runs_append_only
  BEFORE UPDATE OR DELETE ON sales_tax_job_runs
  FOR EACH ROW EXECUTE FUNCTION taxdesk_reject_append_only_mutation();
