import sqlite3
import tempfile
from pathlib import Path

ROOT = Path(__file__).parents[1]
with tempfile.TemporaryDirectory() as temp_dir:
    database_path = Path(temp_dir) / 'operations-dashboard.sqlite'
    conn = sqlite3.connect(database_path)
    for name in ('0001_initial.sql', '0002_conversation_sessions.sql', '0003_outbound_delivery_queue.sql', '0004_ambiguous_delivery_quarantine.sql', '0005_outbound_retry_backoff.sql', '0006_atomic_conversation_outbox.sql'):
        conn.executescript((ROOT / 'migrations' / name).read_text())
    conn.execute("INSERT INTO categories(id, name, created_at, updated_at) VALUES ('daily', 'Daily', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO customers(id, provider_user_id, created_at, updated_at) VALUES ('customer-1', 'wa-1', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO orders(id, customer_id, category_id, payment_method_claim, status, idempotency_key, created_at, updated_at) VALUES ('order-1', 'customer-1', 'daily', 'CASH', 'ISSUED', 'key-1', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO orders(id, customer_id, category_id, payment_method_claim, status, idempotency_key, created_at, updated_at) VALUES ('order-2', 'customer-1', 'daily', 'CASH', 'ISSUED', 'key-2', '2026-01-01', '2026-01-01')")
    conn.executemany(
        """INSERT INTO outbound_messages(id, order_id, recipient_provider_user_id, kind, status, attempts,
           lease_token, lease_expires_at, last_error, created_at, updated_at)
           VALUES (?, ?, 'wa-1', ?, ?, ?, ?, ?, ?, ?, ?)""",
        [
            ('message-pending', 'order-1', 'CUSTOMER_TEXT', 'PENDING', 2, 'lease-active', '2026-05-01T00:05:00Z', None, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z'),
            ('message-failed', 'order-1', 'CUSTOMER_IMAGE', 'FAILED', 3, 'lease-expired', '2026-04-30T23:00:00Z', 'PROVIDER_500', '2026-05-01T00:00:00Z', '2026-05-01T00:01:00Z'),
            ('message-sent', 'order-1', 'ADMIN_NOTIFICATION', 'SENT', 1, None, None, None, '2026-05-01T00:00:00Z', '2026-05-01T00:02:00Z'),
            ('message-dead-letter', 'order-2', 'CUSTOMER_TEXT', 'FAILED', 5, None, None, 'HTTP_401', '2026-05-01T00:00:00Z', '2026-05-01T00:02:30Z'),
        ],
    )
    conn.executemany(
        "INSERT INTO outbound_attempts(id, outbound_message_id, attempt_no, lease_token, status, error_code, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
            ('attempt-1', 'message-pending', 1, 'lease-old', 'FAILED', 'TIMEOUT', '2026-04-30T23:50:00Z'),
            ('attempt-2', 'message-pending', 2, 'lease-active', 'CLAIMED', None, '2026-05-01T00:00:00Z'),
            ('attempt-3', 'message-failed', 1, 'lease-expired', 'FAILED', 'PROVIDER_500', '2026-05-01T00:01:00Z'),
            ('attempt-4', 'message-sent', 1, 'lease-sent', 'SENT', None, '2026-05-01T00:02:00Z'),
        ],
    )
    conn.execute("UPDATE outbound_messages SET delivery_uncertain=1, retryable=0 WHERE id='message-failed'")
    conn.execute("UPDATE outbound_messages SET retryable=0, dead_lettered_at='2026-05-01T00:02:30Z' WHERE id='message-dead-letter'")
    conn.commit()

    timestamp = '2026-05-01T00:03:00Z'
    queue = conn.execute(
        """SELECT COUNT(*) AS total_messages,
           COALESCE(SUM(CASE WHEN status='PENDING' THEN 1 ELSE 0 END),0),
           COALESCE(SUM(CASE WHEN status='FAILED' THEN 1 ELSE 0 END),0),
           COALESCE(SUM(CASE WHEN delivery_uncertain=1 THEN 1 ELSE 0 END),0),
           COALESCE(SUM(CASE WHEN dead_lettered_at IS NOT NULL THEN 1 ELSE 0 END),0),
           COALESCE(SUM(CASE WHEN status IN ('SENT','DELIVERED','READ') THEN 1 ELSE 0 END),0),
           COALESCE(SUM(CASE WHEN lease_token IS NOT NULL AND lease_expires_at > ? THEN 1 ELSE 0 END),0),
           COALESCE(SUM(CASE WHEN lease_token IS NOT NULL AND lease_expires_at <= ? THEN 1 ELSE 0 END),0)
           FROM outbound_messages""",
        (timestamp, timestamp),
    ).fetchone()
    attempts = conn.execute(
        """SELECT COUNT(*),
           COALESCE(SUM(CASE WHEN status='FAILED' THEN 1 ELSE 0 END),0),
           COALESCE(SUM(CASE WHEN status='SENT' THEN 1 ELSE 0 END),0)
           FROM outbound_attempts WHERE created_at >= '2026-04-30T00:03:00Z'""",
    ).fetchone()
    failures = conn.execute("SELECT COUNT(*) FROM outbound_attempts WHERE status='FAILED'").fetchone()[0]
    assert queue == (4, 1, 2, 1, 1, 1, 1, 1), queue
    assert attempts == (4, 2, 1), attempts
    assert failures == 2, failures
    conn.close()

print('operations_dashboard_metrics_ok queue_leases_attempts_failures')
