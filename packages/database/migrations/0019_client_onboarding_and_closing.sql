-- TaxDesk migration 0019: client onboarding date and remarks, closing date and
-- remarks (TD-209).
--
-- A client is "closed" when the firm no longer manages it. Closing reuses the
-- archive state (`deleted_at`): the UI calls it Closed, and every rule that skips
-- archived clients applies unchanged. This migration adds the facts a close
-- records.
--
-- Invariants enforced here as well as in the API:
--   * every client has an onboarding date (the day the firm took the client on,
--     entered by staff and not necessarily the day the record was created);
--   * closing details exist only while the client is archived, and a closing date
--     and closing remarks are set together;
--   * a client is not closed before it was onboarded.
-- Clients archived before this migration keep no closing details (both columns
-- stay NULL), which is why a closed client's details are optional here and
-- required by the API for every new close.
--
-- Never edit this file after it has been applied anywhere. Add a compensating
-- forward migration instead.

ALTER TABLE clients
  ADD COLUMN onboarded_on date,
  ADD COLUMN onboarding_remarks text NOT NULL DEFAULT ''
    CHECK (char_length(onboarding_remarks) <= 1000),
  ADD COLUMN closed_on date,
  ADD COLUMN closing_remarks text
    CHECK (closing_remarks IS NULL OR char_length(btrim(closing_remarks)) BETWEEN 1 AND 500);

-- Existing clients were onboarded on the day their record was created, read in
-- the firm's timezone.
UPDATE clients
SET onboarded_on = (
  created_at AT TIME ZONE COALESCE((SELECT timezone FROM firm_settings LIMIT 1), 'Asia/Karachi')
)::date;

ALTER TABLE clients
  ALTER COLUMN onboarded_on SET NOT NULL,
  ADD CONSTRAINT clients_closing_details_together
    CHECK ((closed_on IS NULL) = (closing_remarks IS NULL)),
  ADD CONSTRAINT clients_closing_details_need_archive
    CHECK (closed_on IS NULL OR deleted_at IS NOT NULL),
  ADD CONSTRAINT clients_closed_not_before_onboarded
    CHECK (closed_on IS NULL OR closed_on >= onboarded_on);
