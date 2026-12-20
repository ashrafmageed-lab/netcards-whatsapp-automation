-- Phase 5: outbound delivery queue, leases, and immutable attempt history.
-- No WhatsApp provider call is made by this migration.

ALTER TABLE outbound_messages ADD COLUMN lease_token TEXT;
ALTER TABLE outbound_messages ADD COLUMN lease_expires_at TEXT;
ALTER TABLE outbound_messages ADD COLUMN last_attempt_at TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_outbound_order_kind
  ON outbound_messages(order_id, kind)
  WHERE order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_outbound_claimable
  ON outbound_messages(status, lease_expires_at, created_at);

CREATE TABLE IF NOT EXISTS outbound_attempts (
  id TEXT PRIMARY KEY,
  outbound_message_id TEXT NOT NULL REFERENCES outbound_messages(id),
  attempt_no INTEGER NOT NULL,
  lease_token TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('CLAIMED', 'SENT', 'FAILED')),
  provider_message_id TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(outbound_message_id, attempt_no)
);

CREATE INDEX IF NOT EXISTS idx_outbound_attempts_message
  ON outbound_attempts(outbound_message_id, attempt_no);

INSERT INTO schema_metadata(key, value)
VALUES ('schema_version', '3')
ON CONFLICT(key) DO UPDATE SET value = excluded.value;
