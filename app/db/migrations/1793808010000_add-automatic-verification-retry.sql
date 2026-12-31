-- Up Migration
ALTER TABLE deployments
  ADD COLUMN automatic_verification_basis text,
  ADD COLUMN automatic_verification_status text,
  ADD COLUMN automatic_verification_retry_count integer NOT NULL DEFAULT 0,
  ADD COLUMN automatic_verification_next_attempt_at timestamptz;

-- Down Migration
ALTER TABLE deployments
  DROP COLUMN automatic_verification_basis,
  DROP COLUMN automatic_verification_status,
  DROP COLUMN automatic_verification_retry_count,
  DROP COLUMN automatic_verification_next_attempt_at;
