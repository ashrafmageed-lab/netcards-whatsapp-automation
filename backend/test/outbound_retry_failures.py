import sqlite3
import tempfile
import uuid
from pathlib import Path

ROOT = Path(__file__).parents[1]
SCHEMA = (ROOT / 'migrations/0001_initial.sql').read_text()
MIGRATION_2 = (ROOT / 'migrations/0002_conversation_sessions.sql').read_text()
MIGRATION_3 = (ROOT / 'migrations/0003_outbound_delivery_queue.sql').read_text()


def claim(conn, timestamp):
    token = f'lease-{uuid.uuid4()}'
    expires = '2026-04-01T00:05:00Z' if timestamp < '2026-04-01T00:05:00Z' else '2026-04-01T00:15:00Z'
    conn.execute('BEGIN IMMEDIATE')
    conn.execute(
        """UPDATE outbound_attempts
           SET status='FAILED', error_code='LEASE_EXPIRED',
               error_message='worker lease expired before completion', completed_at=?
           WHERE outbound_message_id='message-1' AND status='CLAIMED'
             AND EXISTS (
               SELECT 1 FROM outbound_messages
               WHERE id=outbound_attempts.outbound_message_id
                 AND status='PENDING' AND lease_expires_at <= ?
             )""",
        (timestamp, timestamp),
    )
    changed = conn.execute(
        """UPDATE outbound_messages
           SET status='PENDING', attempts=attempts+1, last_attempt_at=?, lease_token=?, lease_expires_at=?, updated_at=?
           WHERE id='message-1' AND status IN ('PENDING', 'FAILED')
             AND (lease_expires_at IS NULL OR lease_expires_at <= ?)""",
        (timestamp, token, expires, timestamp, timestamp),
    ).rowcount
    attempt = conn.execute(
        """INSERT INTO outbound_attempts(id, outbound_message_id, attempt_no, lease_token, status, created_at)
           SELECT ?, id, attempts, ?, 'CLAIMED', ? FROM outbound_messages
           WHERE id='message-1' AND status='PENDING' AND lease_token=?""",
        (f'attempt-{uuid.uuid4()}', token, timestamp, token),
    ).rowcount
    conn.commit()
    assert changed == attempt == 1, (changed, attempt)
    return token


def result(conn, token, status, timestamp, error_code=None):
    conn.execute('BEGIN IMMEDIATE')
    message_changed = conn.execute(
        """UPDATE outbound_messages
           SET status=?, last_error=?, lease_token=NULL, lease_expires_at=NULL, updated_at=?
           WHERE id='message-1' AND status='PENDING' AND lease_token=?""",
        (status, error_code, timestamp, token),
    ).rowcount
    attempt_changed = conn.execute(
        """UPDATE outbound_attempts
           SET status=?, error_code=?, completed_at=?
           WHERE outbound_message_id='message-1' AND lease_token=? AND status='CLAIMED'""",
        (status, error_code, timestamp, token),
    ).rowcount
    conn.commit()
    return message_changed, attempt_changed


with tempfile.NamedTemporaryFile(suffix='.sqlite') as db_file:
    conn = sqlite3.connect(db_file.name)
    conn.executescript(SCHEMA)
    conn.executescript(MIGRATION_2)
    conn.executescript(MIGRATION_3)
    conn.execute("INSERT INTO categories(id, name, created_at, updated_at) VALUES ('daily', 'Daily', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO customers(id, provider_user_id, created_at, updated_at) VALUES ('customer-1', 'wa-1', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO cards(id, category_id, username, password_ciphertext, status, order_id, created_at, updated_at) VALUES ('card-1', 'daily', 'user-1', 'ciphertext', 'ISSUED', 'order-1', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO orders(id, customer_id, category_id, card_id, payment_method_claim, status, idempotency_key, created_at, updated_at) VALUES ('order-1', 'customer-1', 'daily', 'card-1', 'CASH', 'ISSUED', 'key-1', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO outbound_messages(id, order_id, recipient_provider_user_id, kind, created_at, updated_at) VALUES ('message-1', 'order-1', 'wa-1', 'CUSTOMER_TEXT', '2026-04-01T00:00:00Z', '2026-04-01T00:00:00Z')")
    conn.commit()

    # Attempt 1 fails normally and returns the message to PENDING.
    token_1 = claim(conn, '2026-04-01T00:00:00Z')
    assert result(conn, token_1, 'FAILED', '2026-04-01T00:01:00Z', 'TIMEOUT') == (1, 1)

    # Attempt 2 is claimed; a late result from attempt 1 is rejected.
    token_2 = claim(conn, '2026-04-01T00:02:00Z')
    assert result(conn, token_1, 'FAILED', '2026-04-01T00:03:00Z', 'LATE_RESULT') == (0, 0)
    assert conn.execute("SELECT status, attempts FROM outbound_messages WHERE id='message-1'").fetchone() == ('PENDING', 2)

    # Attempt 2 worker dies. A new worker can reclaim only after the lease expires.
    token_3 = claim(conn, '2026-04-01T00:08:00Z')
    assert result(conn, token_2, 'FAILED', '2026-04-01T00:08:30Z', 'STALE_LEASE') == (0, 0)
    assert result(conn, token_3, 'FAILED', '2026-04-01T00:09:00Z', 'PROVIDER_500') == (1, 1)

    # Attempt 4 succeeds; a repeated completion with the old lease is rejected.
    token_4 = claim(conn, '2026-04-01T00:10:00Z')
    assert result(conn, token_4, 'SENT', '2026-04-01T00:11:00Z') == (1, 1)
    assert result(conn, token_4, 'SENT', '2026-04-01T00:12:00Z') == (0, 0)

    message = conn.execute("SELECT status, attempts, lease_token, lease_expires_at FROM outbound_messages WHERE id='message-1'").fetchone()
    attempts = conn.execute("SELECT attempt_no, status, error_code FROM outbound_attempts WHERE outbound_message_id='message-1' ORDER BY attempt_no").fetchall()
    card_order = conn.execute("SELECT status, order_id FROM cards WHERE id='card-1'").fetchone()
    assert message == ('SENT', 4, None, None), message
    assert attempts == [
        (1, 'FAILED', 'TIMEOUT'),
        (2, 'FAILED', 'LEASE_EXPIRED'),
        (3, 'FAILED', 'PROVIDER_500'),
        (4, 'SENT', None),
    ], attempts
    assert card_order == ('ISSUED', 'order-1'), card_order
    conn.close()

print('outbound_retry_failures_ok four_attempt_history_stale_leases_rejected')
