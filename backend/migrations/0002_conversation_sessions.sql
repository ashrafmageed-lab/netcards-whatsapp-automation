-- Phase 2: customer/session lookup support.
-- No inventory state is changed by this migration.

CREATE INDEX IF NOT EXISTS idx_customers_last_seen
  ON customers(last_seen_at, updated_at);

CREATE INDEX IF NOT EXISTS idx_sessions_expiry_state
  ON conversation_sessions(expires_at, state);

INSERT INTO schema_metadata(key, value)
VALUES ('schema_version', '2')
ON CONFLICT(key) DO UPDATE SET value = excluded.value;
