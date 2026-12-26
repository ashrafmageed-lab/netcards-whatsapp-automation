import sqlite3
import tempfile
from pathlib import Path

ROOT = Path(__file__).parents[1]
with tempfile.NamedTemporaryFile(suffix='.sqlite') as db_file:
    conn = sqlite3.connect(db_file.name)
    for name in (
        '0001_initial.sql',
        '0002_conversation_sessions.sql',
        '0003_outbound_delivery_queue.sql',
        '0004_outbound_retry_backoff.sql',
    ):
        conn.executescript((ROOT / 'migrations' / name).read_text())
    conn.execute("INSERT INTO categories(id, name, created_at, updated_at) VALUES ('daily', 'Daily', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO customers(id, provider_user_id, created_at, updated_at) VALUES ('customer-1', 'wa-1', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO cards(id, category_id, username, password_ciphertext, status, order_id, created_at, updated_at) VALUES ('card-1', 'daily', 'u1', 'cipher', 'ISSUED', 'order-1', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO orders(id, customer_id, category_id, card_id, payment_method_claim, status, idempotency_key, created_at, updated_at) VALUES ('order-1', 'customer-1', 'daily', 'card-1', 'CASH', 'ISSUED', 'key-1', '2026-01-01', '2026-01-01')")
    conn.executemany(
        """INSERT INTO outbound_messages(id, order_id, recipient_provider_user_id, kind, status, attempts,
           max_attempts, dead_lettered_at, lease_token, lease_expires_at, last_error, created_at, updated_at)
           VALUES (?, 'order-1', 'wa-1', ?, ?, ?, 3, ?, ?, ?, ?, ?, ?)""",
        [
            ('message-pending', 'CUSTOMER_TEXT', 'PENDING', 2, None, 'lease-active', '2026-05-01T00:05:00Z', None, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z'),
            ('message-failed', 'CUSTOMER_IMAGE', 'FAILED', 3, '2026-05-01T00:01:00Z', 'lease-expired', '2026-04-30T23:00:00Z', 'PROVIDER_500', '2026-05-01T00:00:00Z', '2026-05-01T00:01:00Z'),
            ('message-sent', 'ADMIN_NOTIFICATION', 'SENT', 1, None, None, None, None, '2026-05-01T00:00:00Z', '2026-05-01T00:02:00Z'),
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
    conn.commit()

    timestamp = '2026-05-01T00:03:00Z'
    queue = conn.execute(
        """SELECT COUNT(*) AS total_messages,
           COALESCE(SUM(CASE WHEN status='PENDING' THEN 1 ELSE 0 END),0),
           COALESCE(SUM(CASE WHEN status='FAILED' THEN 1 ELSE 0 END),0),
           COALESCE(SUM(CASE WHEN status='FAILED' AND dead_lettered_at IS NOT NULL THEN 1 ELSE 0 END),0),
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
    assert queue == (3, 1, 1, 1, 1, 1, 1), queue
    assert attempts == (4, 2, 1), attempts
    assert failures == 2, failures

    # Manual retry requeues only dead-lettered message and never alters card status.
    conn.execute('BEGIN IMMEDIATE')
    changed = conn.execute(
        """UPDATE outbound_messages
           SET status='PENDING', dead_lettered_at=NULL, next_attempt_at=NULL,
               max_attempts=CASE WHEN attempts + 1 > max_attempts THEN attempts + 1 ELSE max_attempts END,
               lease_token=NULL, lease_expires_at=NULL, updated_at=?
           WHERE id='message-failed' AND status='FAILED' AND dead_lettered_at IS NOT NULL""",
        (timestamp,),
    ).rowcount
    conn.execute(
        """INSERT INTO audit_logs(actor_type, actor_id, action, entity_type, entity_id, details_json, created_at)
           SELECT 'ADMIN', 'operations-dashboard', 'OUTBOUND_MANUAL_RETRY', 'OUTBOUND_MESSAGE', id,
                  json_object('orderId', order_id, 'kind', kind, 'attempts', attempts, 'maxAttempts', max_attempts), ?
           FROM outbound_messages WHERE id='message-failed' AND status='PENDING' AND dead_lettered_at IS NULL""",
        (timestamp,),
    )
    conn.commit()
    assert changed == 1
    assert conn.execute("SELECT status, attempts, max_attempts, dead_lettered_at FROM outbound_messages WHERE id='message-failed'").fetchone() == ('PENDING', 3, 4, None)
    assert conn.execute("SELECT status FROM cards WHERE id='card-1'").fetchone()[0] == 'ISSUED'
    assert conn.execute("SELECT COUNT(*) FROM audit_logs WHERE action='OUTBOUND_MANUAL_RETRY'").fetchone()[0] == 1
    conn.close()

print('operations_dashboard_metrics_ok queue_leases_attempts_failures')
