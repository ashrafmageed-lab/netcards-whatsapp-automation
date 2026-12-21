-- Phase 4: quarantine sends whose provider outcome cannot be proven.
-- Existing status values remain valid; delivery_uncertain prevents automatic reclaim.
ALTER TABLE outbound_messages
  ADD COLUMN delivery_uncertain INTEGER NOT NULL DEFAULT 0
  CHECK (delivery_uncertain IN (0, 1));

ALTER TABLE outbound_attempts
  ADD COLUMN delivery_uncertain INTEGER NOT NULL DEFAULT 0
  CHECK (delivery_uncertain IN (0, 1));

CREATE INDEX IF NOT EXISTS idx_outbound_uncertain
  ON outbound_messages(delivery_uncertain, status, updated_at);

INSERT INTO schema_metadata(key, value)
VALUES ('schema_version', '4')
ON CONFLICT(key) DO UPDATE SET value = excluded.value;
