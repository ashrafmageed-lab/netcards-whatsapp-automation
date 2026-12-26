-- Phase B1: outbound retry backoff, attempt limits, and dead-letter guard.
-- Backwards compatible with 0001-0003; no inventory state is changed and no provider call is made.

ALTER TABLE outbound_messages ADD COLUMN next_attempt_at TEXT;
ALTER TABLE outbound_messages ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 5;
ALTER TABLE outbound_messages ADD COLUMN dead_lettered_at TEXT;

CREATE INDEX IF NOT EXISTS idx_outbound_retry_due
  ON outbound_messages(status, dead_lettered_at, next_attempt_at, lease_expires_at);

INSERT INTO schema_metadata(key, value)
VALUES ('schema_version', '4')
ON CONFLICT(key) DO UPDATE SET value = excluded.value;
