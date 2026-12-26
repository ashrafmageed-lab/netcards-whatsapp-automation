-- Phase 5: bounded outbound retry scheduling and dead-letter metadata.
-- Forward-only addition after Gravity's schema version 4 quarantine migration.
-- Existing delivery_uncertain/retryable safety columns remain authoritative.
-- No inventory/card/order state is changed by this migration.

ALTER TABLE outbound_messages ADD COLUMN next_attempt_at TEXT;
ALTER TABLE outbound_messages
  ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 5
  CHECK (max_attempts BETWEEN 1 AND 100);
ALTER TABLE outbound_messages ADD COLUMN dead_lettered_at TEXT;

CREATE INDEX IF NOT EXISTS idx_outbound_retry_due
  ON outbound_messages(status, dead_lettered_at, next_attempt_at, lease_expires_at);

INSERT INTO schema_metadata(key, value)
VALUES ('schema_version', '5')
ON CONFLICT(key) DO UPDATE SET value = excluded.value;
