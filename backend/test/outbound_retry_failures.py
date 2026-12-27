import sqlite3
import tempfile
import uuid
from pathlib import Path

ROOT = Path(__file__).parents[1]
MIGRATIONS = [
    ROOT / 'migrations/0001_initial.sql',
    ROOT / 'migrations/0002_conversation_sessions.sql',
    ROOT / 'migrations/0003_outbound_delivery_queue.sql',
    ROOT / 'migrations/0004_ambiguous_delivery_quarantine.sql',
    ROOT / 'migrations/0005_outbound_retry_backoff.sql',
    ROOT / 'migrations/0006_atomic_conversation_outbox.sql',
]


def claim(conn, message_id, timestamp):
    token = f'lease-{uuid.uuid4()}'
    expires = '2026-04-01T00:05:00Z' if timestamp < '2026-04-01T00:05:00Z' else '2026-04-01T00:15:00Z'
    conn.execute('BEGIN IMMEDIATE')
    conn.execute(
        """UPDATE outbound_attempts
           SET status='FAILED', delivery_uncertain=1, retryable=0, error_code='LEASE_EXPIRED',
               error_message='worker lease expired before completion', completed_at=?
           WHERE outbound_message_id=? AND status='CLAIMED'
             AND EXISTS (
               SELECT 1 FROM outbound_messages
               WHERE id=outbound_attempts.outbound_message_id
                 AND status='PENDING' AND lease_expires_at <= ?
             )""",
        (timestamp, message_id, timestamp),
    )
    conn.execute(
        """UPDATE outbound_messages
           SET status='FAILED', delivery_uncertain=1,
               last_error='delivery_outcome_unknown_after_lease_expiry', retryable=0,
               lease_token=NULL, lease_expires_at=NULL, updated_at=?
           WHERE id=? AND status='PENDING' AND lease_token IS NOT NULL
             AND lease_expires_at <= ?
             AND EXISTS (
               SELECT 1 FROM outbound_attempts
               WHERE outbound_message_id=outbound_messages.id
                 AND lease_token=outbound_messages.lease_token
                 AND status='FAILED' AND delivery_uncertain=1
                 AND error_code='LEASE_EXPIRED'
             )""",
        (timestamp, message_id, timestamp),
    )
    changed = conn.execute(
        """UPDATE outbound_messages
           SET status='PENDING', attempts=attempts+1, last_attempt_at=?, lease_token=?, lease_expires_at=?, updated_at=?
           WHERE id=? AND delivery_uncertain=0
             AND (status='PENDING' OR (status='FAILED' AND retryable=1))
             AND (lease_expires_at IS NULL OR lease_expires_at <= ?)""",
        (timestamp, token, expires, timestamp, message_id, timestamp),
    ).rowcount
    attempt = conn.execute(
        """INSERT INTO outbound_attempts(id, outbound_message_id, attempt_no, lease_token, status, created_at)
           SELECT ?, id, attempts, ?, 'CLAIMED', ? FROM outbound_messages
           WHERE id=? AND status='PENDING' AND lease_token=?""",
        (f'attempt-{uuid.uuid4()}', token, timestamp, message_id, token),
    ).rowcount
    conn.commit()
    assert changed == attempt, (changed, attempt)
    return token if changed == 1 else None


def result(conn, message_id, token, status, timestamp, error_code=None, uncertain=False, retryable=False):
    stored_status = 'FAILED' if status == 'UNKNOWN' else status
    delivery_uncertain = 1 if status == 'UNKNOWN' or uncertain else 0
    can_retry = 1 if status == 'FAILED' and retryable else 0
    conn.execute('BEGIN IMMEDIATE')
    message_changed = conn.execute(
        """UPDATE outbound_messages
           SET status=?, delivery_uncertain=?, retryable=?, last_error=?, lease_token=NULL, lease_expires_at=NULL, updated_at=?
           WHERE id=? AND status='PENDING' AND lease_token=?""",
        (stored_status, delivery_uncertain, can_retry, error_code, timestamp, message_id, token),
    ).rowcount
    attempt_changed = conn.execute(
        """UPDATE outbound_attempts
           SET status=?, delivery_uncertain=?, retryable=?, error_code=?, completed_at=?
           WHERE outbound_message_id=? AND lease_token=? AND status='CLAIMED'""",
        (stored_status, delivery_uncertain, can_retry, error_code, timestamp, message_id, token),
    ).rowcount
    conn.commit()
    return message_changed, attempt_changed


with tempfile.TemporaryDirectory() as temp_dir:
    database_path = Path(temp_dir) / 'outbound-retry.sqlite'
    conn = sqlite3.connect(database_path)
    for migration in MIGRATIONS:
        conn.executescript(migration.read_text())

    conn.execute("INSERT INTO categories(id, name, created_at, updated_at) VALUES ('daily', 'Daily', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO customers(id, provider_user_id, created_at, updated_at) VALUES ('customer-1', 'wa-1', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO cards(id, category_id, username, password_ciphertext, status, order_id, created_at, updated_at) VALUES ('card-1', 'daily', 'user-1', 'ciphertext', 'ISSUED', 'order-1', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO orders(id, customer_id, category_id, card_id, payment_method_claim, status, idempotency_key, created_at, updated_at) VALUES ('order-1', 'customer-1', 'daily', 'card-1', 'CASH', 'ISSUED', 'key-1', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO outbound_messages(id, order_id, recipient_provider_user_id, kind, created_at, updated_at) VALUES ('message-1', 'order-1', 'wa-1', 'CUSTOMER_TEXT', '2026-04-01T00:00:00Z', '2026-04-01T00:00:00Z')")
    conn.execute("INSERT INTO outbound_messages(id, order_id, recipient_provider_user_id, kind, created_at, updated_at) VALUES ('message-2', 'order-1', 'wa-1', 'CUSTOMER_IMAGE', '2026-04-01T00:00:00Z', '2026-04-01T00:00:00Z')")
    conn.execute("INSERT INTO outbound_messages(id, recipient_provider_user_id, kind, created_at, updated_at) VALUES ('message-3', 'wa-1', 'ADMIN_NOTIFICATION', '2026-04-01T00:00:00Z', '2026-04-01T00:00:00Z')")
    conn.execute("INSERT INTO outbound_messages(id, recipient_provider_user_id, kind, created_at, updated_at) VALUES ('message-4', 'wa-1', 'CUSTOMER_TEXT', '2026-04-01T00:00:00Z', '2026-04-01T00:00:00Z')")
    conn.commit()

    # A definite provider rejection can be retried.
    token_1 = claim(conn, 'message-1', '2026-04-01T00:00:00Z')
    assert token_1
    assert result(conn, 'message-1', token_1, 'FAILED', '2026-04-01T00:01:00Z', 'HTTP_429', retryable=True) == (1, 1)
    token_2 = claim(conn, 'message-1', '2026-04-01T00:02:00Z')
    assert token_2
    assert result(conn, 'message-1', token_1, 'FAILED', '2026-04-01T00:03:00Z', 'STALE_RESULT') == (0, 0)
    assert result(conn, 'message-1', token_2, 'SENT', '2026-04-01T00:04:00Z') == (1, 1)

    # A permanent explicit rejection is not retried.
    token_auth = claim(conn, 'message-4', '2026-04-01T00:00:00Z')
    assert token_auth
    assert result(conn, 'message-4', token_auth, 'FAILED', '2026-04-01T00:01:00Z', 'HTTP_401') == (1, 1)
    assert claim(conn, 'message-4', '2026-04-01T00:10:00Z') is None
    permanent = conn.execute(
        "SELECT status, delivery_uncertain, retryable, attempts FROM outbound_messages WHERE id='message-4'"
    ).fetchone()
    assert permanent == ('FAILED', 0, 0, 1), permanent

    # An explicit UNKNOWN result is quarantined and never automatically reclaimed.
    token_unknown = claim(conn, 'message-2', '2026-04-01T00:00:00Z')
    assert token_unknown
    assert result(conn, 'message-2', token_unknown, 'UNKNOWN', '2026-04-01T00:01:00Z', 'NETWORK_TIMEOUT') == (1, 1)
    assert claim(conn, 'message-2', '2026-04-01T00:10:00Z') is None
    unknown = conn.execute(
        "SELECT status, delivery_uncertain, retryable, attempts, lease_token FROM outbound_messages WHERE id='message-2'"
    ).fetchone()
    assert unknown == ('FAILED', 1, 0, 1, None), unknown

    # A worker crash after claiming is conservatively quarantined after lease expiry.
    token_crashed = claim(conn, 'message-3', '2026-04-01T00:05:00Z')
    assert token_crashed
    assert claim(conn, 'message-3', '2026-04-01T00:16:00Z') is None
    quarantined = conn.execute(
        "SELECT status, delivery_uncertain, retryable, attempts, lease_token, last_error FROM outbound_messages WHERE id='message-3'"
    ).fetchone()
    assert quarantined == ('FAILED', 1, 0, 1, None, 'delivery_outcome_unknown_after_lease_expiry'), quarantined
    attempts = conn.execute(
        "SELECT attempt_no, status, delivery_uncertain, retryable, error_code FROM outbound_attempts WHERE outbound_message_id='message-3' ORDER BY attempt_no"
    ).fetchall()
    assert attempts == [(1, 'FAILED', 1, 0, 'LEASE_EXPIRED')], attempts

    card_order = conn.execute("SELECT status, order_id FROM cards WHERE id='card-1'").fetchone()
    assert card_order == ('ISSUED', 'order-1'), card_order
    conn.close()

print('outbound_retry_failures_ok definite_rejection_retry_unknown_quarantine_expired_lease_quarantine')
