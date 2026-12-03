-- TaxDesk migration 0014: service categories and service-owned workflows
-- (Epic 3, TD-311).
--
-- Every service belongs to exactly one firm-managed category and owns exactly
-- one workflow template. New cases follow the latest published version of the
-- service's template, so staff never choose a workflow when opening a case.
-- Cases keep their workflow snapshot; nothing here touches `tax_cases`.
--
-- This migration requires an empty service catalog: the local and staging
-- databases were reset before TD-311, so there are no services to backfill.
-- It stops with an explanation rather than guessing a category or workflow.
--
-- Invariants enforced here as well as in the API:
--   * category names are unique among active categories (case-insensitive);
--   * categories are archived, never deleted;
--   * an active service always points at an active category, so a category
--     with active services cannot be archived;
--   * a service's workflow template always has a published version.
--
-- Never edit this file after it has been applied anywhere. Add a compensating
-- forward migration instead.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM service_types) THEN
    RAISE EXCEPTION 'Migration 0014 needs an empty service catalog. Reset the database before applying TD-311.'
      USING ERRCODE = 'check_violation';
  END IF;
END
$$;

CREATE TABLE service_categories (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
  sort_order integer NOT NULL CHECK (sort_order BETWEEN 0 AND 9999),
  created_by uuid REFERENCES users (id),
  -- Archive state. Archived categories keep their (archived) services and
  -- cannot be chosen for services.
  deleted_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  version integer NOT NULL CHECK (version > 0)
);

CREATE UNIQUE INDEX service_categories_active_name_key ON service_categories (lower(name))
  WHERE deleted_at IS NULL;

CREATE FUNCTION taxdesk_reject_service_category_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Service categories are archived, never deleted' USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER service_categories_no_delete
  BEFORE DELETE ON service_categories
  FOR EACH ROW EXECUTE FUNCTION taxdesk_reject_service_category_delete();

-- Archiving takes the category's row lock first, so a concurrent service write
-- (which reads the category FOR SHARE) either commits before this check or
-- sees the archive and fails.
CREATE FUNCTION taxdesk_guard_service_category_archive() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM service_types WHERE category_id = NEW.id AND deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'A category with active services cannot be archived'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER service_categories_archive_guard
  BEFORE UPDATE ON service_categories
  FOR EACH ROW EXECUTE FUNCTION taxdesk_guard_service_category_archive();

INSERT INTO service_categories (id, name, description, sort_order, created_by, deleted_at, created_at, updated_at, version)
VALUES
  ('019ab3f0-0000-7000-8000-000000000001', 'Income Tax', '', 10, NULL, NULL, now(), now(), 1),
  ('019ab3f0-0000-7000-8000-000000000002', 'Sales Tax', '', 20, NULL, NULL, now(), now(), 1),
  ('019ab3f0-0000-7000-8000-000000000003', 'Sales Tax on Services', '', 30, NULL, NULL, now(), now(), 1),
  ('019ab3f0-0000-7000-8000-000000000004', 'Agri. Income Tax', '', 40, NULL, NULL, now(), now(), 1);

-- ---------------------------------------------------------------------------
-- Services: required category and required workflow
-- ---------------------------------------------------------------------------

ALTER TABLE service_types RENAME COLUMN default_workflow_template_id TO workflow_template_id;
ALTER TABLE service_types ALTER COLUMN workflow_template_id SET NOT NULL;
ALTER TABLE service_types ADD COLUMN category_id uuid NOT NULL REFERENCES service_categories (id);

CREATE INDEX service_types_category_idx ON service_types (category_id) WHERE deleted_at IS NULL;
CREATE INDEX service_types_workflow_template_idx ON service_types (workflow_template_id);

CREATE FUNCTION taxdesk_guard_service_type_links() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.deleted_at IS NULL AND (
    TG_OP = 'INSERT'
    OR NEW.category_id IS DISTINCT FROM OLD.category_id
    OR OLD.deleted_at IS NOT NULL
  ) THEN
    PERFORM 1 FROM service_categories
      WHERE id = NEW.category_id AND deleted_at IS NULL
      FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'An active service needs an active category' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF (TG_OP = 'INSERT' OR NEW.workflow_template_id IS DISTINCT FROM OLD.workflow_template_id)
    AND NOT EXISTS (
      SELECT 1 FROM workflow_template_versions
      WHERE template_id = NEW.workflow_template_id AND state = 'published'
    ) THEN
    RAISE EXCEPTION 'A service''s workflow needs a published version' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER service_types_link_guard
  BEFORE INSERT OR UPDATE ON service_types
  FOR EACH ROW EXECUTE FUNCTION taxdesk_guard_service_type_links();
