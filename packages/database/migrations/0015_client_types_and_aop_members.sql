-- TaxDesk migration 0015: client types and AOP membership (Epic 2, TD-208;
-- ADR 0014).
--
-- The `business` client type is replaced by `aop` (association of persons) and
-- `company`. Only an individual may carry a CNIC; an AOP and a company carry
-- an NTN, which the API requires.
--
-- This migration requires that no `business` client exists: the local and
-- staging databases held no clients when TD-208 shipped, so nothing needs to
-- be reclassified. It stops with an explanation rather than guessing a type.
--
-- `aop_members` links an AOP client to an individual client, many-to-many and
-- independent of client groups (`parent_client_id`). Invariants enforced here
-- as well as in the API:
--   * a pair is listed once (primary key);
--   * the AOP side is an `aop` and the member side an `individual` (trigger;
--     a client's type never changes, so the check cannot go stale);
--   * a share, when recorded, is 1 to 10000 basis points.
-- The 50-member cap and the "only active individuals can be newly added" rule
-- live in the shared contract and the API. Archiving either client keeps the
-- link.
--
-- Never edit this file after it has been applied anywhere. Add a compensating
-- forward migration instead.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM clients WHERE client_type = 'business') THEN
    RAISE EXCEPTION 'Migration 0015 needs a database without business clients. Reset the database before applying TD-208.'
      USING ERRCODE = 'check_violation';
  END IF;
END
$$;

ALTER TABLE clients
  DROP CONSTRAINT clients_client_type_check,
  DROP CONSTRAINT clients_business_has_no_cnic,
  ADD CONSTRAINT clients_client_type_check CHECK (client_type IN ('individual', 'aop', 'company')),
  ADD CONSTRAINT clients_only_individual_has_cnic CHECK (
    client_type = 'individual' OR cnic_ciphertext IS NULL
  );

CREATE TABLE aop_members (
  aop_client_id uuid NOT NULL REFERENCES clients (id),
  member_client_id uuid NOT NULL REFERENCES clients (id),
  share_basis_points integer CHECK (share_basis_points BETWEEN 1 AND 10000),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (aop_client_id, member_client_id),
  CONSTRAINT aop_members_not_self CHECK (aop_client_id <> member_client_id)
);

-- An individual's AOP list reads memberships by member.
CREATE INDEX aop_members_member_idx ON aop_members (member_client_id);

CREATE FUNCTION taxdesk_guard_aop_member() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT client_type FROM clients WHERE id = NEW.aop_client_id) IS DISTINCT FROM 'aop' THEN
    RAISE EXCEPTION 'only an AOP client can have AOP members'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'aop_members_types';
  END IF;
  IF (SELECT client_type FROM clients WHERE id = NEW.member_client_id) IS DISTINCT FROM 'individual' THEN
    RAISE EXCEPTION 'only an individual client can be an AOP member'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'aop_members_types';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER aop_members_types
  BEFORE INSERT OR UPDATE ON aop_members
  FOR EACH ROW EXECUTE FUNCTION taxdesk_guard_aop_member();
