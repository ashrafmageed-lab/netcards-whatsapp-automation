-- Phase 6: fenced webhook processing and atomic conversation reply outbox.
-- Legacy PROCESSING rows without a lease remain quarantined; they are not reclaimed blindly.

ALTER TABLE message_events ADD COLUMN processing_token TEXT;
ALTER TABLE message_events ADD COLUMN processing_lease_expires_at TEXT;
ALTER TABLE message_events ADD COLUMN processing_attempts INTEGER NOT NULL DEFAULT 0
  CHECK (processing_attempts >= 0);
ALTER TABLE message_events ADD COLUMN conversation_required INTEGER NOT NULL DEFAULT 0
  CHECK (conversation_required IN (0, 1));
ALTER TABLE message_events ADD COLUMN conversation_customer_id TEXT;
ALTER TABLE message_events ADD COLUMN conversation_committed INTEGER NOT NULL DEFAULT 0
  CHECK (conversation_committed IN (0, 1));

ALTER TABLE conversation_sessions ADD COLUMN revision INTEGER NOT NULL DEFAULT 0
  CHECK (revision >= 0);
ALTER TABLE conversation_sessions ADD COLUMN last_event_id TEXT;

ALTER TABLE outbound_messages ADD COLUMN body TEXT;
ALTER TABLE outbound_messages ADD COLUMN source_event_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_outbound_source_event
  ON outbound_messages(source_event_id)
  WHERE source_event_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_message_events_processing_lease
  ON message_events(status, processing_lease_expires_at);

CREATE TRIGGER IF NOT EXISTS trg_message_event_conversation_completion
BEFORE UPDATE OF status ON message_events
WHEN NEW.status = 'PROCESSED'
  AND OLD.status = 'PROCESSING'
  AND NEW.conversation_required = 1
BEGIN
  SELECT CASE
    WHEN NEW.conversation_committed <> 1 OR NEW.conversation_customer_id IS NULL
    THEN RAISE(ABORT, 'conversation_commit_marker_missing')
  END;
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM conversation_sessions
      WHERE customer_id = NEW.conversation_customer_id
    )
    THEN RAISE(ABORT, 'conversation_session_missing')
  END;
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM outbound_messages
      WHERE source_event_id = NEW.provider_event_id
        AND kind = 'CUSTOMER_TEXT'
        AND body IS NOT NULL
        AND recipient_provider_user_id = (
          SELECT provider_user_id FROM customers WHERE id = NEW.conversation_customer_id
        )
    )
    THEN RAISE(ABORT, 'conversation_reply_outbox_missing')
  END;
END;

INSERT INTO schema_metadata(key, value)
VALUES ('schema_version', '6')
ON CONFLICT(key) DO UPDATE SET value = excluded.value;
