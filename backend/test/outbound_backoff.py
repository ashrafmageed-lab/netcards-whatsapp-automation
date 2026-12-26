import sqlite3
import tempfile
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).parents[1]
MIGRATIONS = [
    'migrations/0001_initial.sql',
    'migrations/0002_conversation_sessions.sql',
    'migrations/0003_outbound_delivery_queue.sql',
    'migrations/0004_outbound_retry_backoff.sql',
]


def iso(dt):
    return dt.strftime('%Y-%m-%dT%H:%M:%SZ')


def claim(conn, message_id, now_dt):
    ts = iso(now_dt)
    expires = iso(now_dt + timedelta(minutes=5))
    token = f'lease-{uuid.uuid4()}'
    conn.execute('BEGIN IMMEDIATE')
    conn.execute(
        """UPDATE outbound_attempts
           SET status='FAILED', error_code='LEASE_EXPIRED',
               error_message='worker lease expired before completion', completed_at=?
           WHERE outbound_message_id=? AND status='CLAIMED'
             AND EXISTS (
               SELECT 1 FROM outbound_messages
               WHERE id=outbound_attempts.outbound_message_id
                 AND status='PENDING' AND lease_expires_at <= ?
             )""",
        (ts, message_id, ts),
    )
    conn.execute(
        """UPDATE outbound_messages
           SET status='FAILED', dead_lettered_at=?, next_attempt_at=NULL,
               last_error='LEASE_EXPIRED: max_attempts_reached',
               lease_token=NULL, lease_expires_at=NULL, updated_at=?
           WHERE id=? AND status='PENDING' AND lease_expires_at <= ?
             AND dead_lettered_at IS NULL AND attempts >= max_attempts""",
        (ts, ts, message_id, ts),
    )
    changed = conn.execute(
        """UPDATE outbound_messages
           SET status='PENDING', attempts=attempts+1, last_attempt_at=?,
               next_attempt_at=NULL, lease_token=?, lease_expires_at=?, updated_at=?
           WHERE id=? AND status IN ('PENDING', 'FAILED')
             AND dead_lettered_at IS NULL
             AND attempts < max_attempts
             AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
             AND (lease_expires_at IS NULL OR lease_expires_at <= ?)""",
        (ts, token, expires, ts, message_id, ts, ts),
    ).rowcount
    attempt_inserted = conn.execute(
        """INSERT INTO outbound_attempts(id, outbound_message_id, attempt_no, lease_token, status, created_at)
           SELECT ?, id, attempts, ?, 'CLAIMED', ? FROM outbound_messages
           WHERE id=? AND status='PENDING' AND lease_token=?""",
        (f'attempt-{uuid.uuid4()}', token, ts, message_id, token),
    ).rowcount
    conn.commit()
    if changed == 1 and attempt_inserted == 1:
        return token
    return None


def fail_result(conn, message_id, token, now_dt, retryable=True, error_code='RATE_LIMIT'):
    ts = iso(now_dt)
    row = conn.execute(
        'SELECT attempts, max_attempts FROM outbound_messages WHERE id=? AND lease_token=?',
        (message_id, token),
    ).fetchone()
    assert row is not None
    attempts, max_attempts = row
    if not retryable or attempts >= max_attempts:
        next_attempt = None
        dead_lettered = ts
    else:
        delay = min(30 * (2 ** (attempts - 1)), 1800)
        next_attempt = iso(now_dt + timedelta(seconds=delay))
        dead_lettered = None

    conn.execute('BEGIN IMMEDIATE')
    m_changed = conn.execute(
        """UPDATE outbound_messages
           SET status='FAILED', last_error=?, next_attempt_at=?, dead_lettered_at=?,
               lease_token=NULL, lease_expires_at=NULL, updated_at=?
           WHERE id=? AND status='PENDING' AND lease_token=?""",
        (error_code, next_attempt, dead_lettered, ts, message_id, token),
    ).rowcount
    a_changed = conn.execute(
        """UPDATE outbound_attempts
           SET status='FAILED', error_code=?, completed_at=?
           WHERE outbound_message_id=? AND lease_token=? AND status='CLAIMED'""",
        (error_code, ts, message_id, token),
    ).rowcount
    conn.commit()
    assert m_changed == a_changed == 1


with tempfile.NamedTemporaryFile(suffix='.sqlite') as db_file:
    conn = sqlite3.connect(db_file.name)
    for migration in MIGRATIONS:
        conn.executescript((ROOT / migration).read_text())

    version = conn.execute("SELECT value FROM schema_metadata WHERE key='schema_version'").fetchone()[0]
    assert version == '4', version

    conn.execute("INSERT INTO categories(id, name, created_at, updated_at) VALUES ('daily', 'Daily', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO customers(id, provider_user_id, created_at, updated_at) VALUES ('c1', 'wa-1', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO cards(id, category_id, username, password_ciphertext, status, order_id, created_at, updated_at) VALUES ('card-1', 'daily', 'u1', 'cipher', 'ISSUED', 'o1', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO orders(id, customer_id, category_id, card_id, payment_method_claim, status, idempotency_key, created_at, updated_at) VALUES ('o1', 'c1', 'daily', 'card-1', 'CASH', 'ISSUED', 'k1', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO outbound_messages(id, order_id, recipient_provider_user_id, kind, max_attempts, created_at, updated_at) VALUES ('m1', 'o1', 'wa-1', 'CUSTOMER_TEXT', 3, '2026-04-01T00:00:00Z', '2026-04-01T00:00:00Z')")
    conn.execute("INSERT INTO outbound_messages(id, order_id, recipient_provider_user_id, kind, max_attempts, created_at, updated_at) VALUES ('m2', 'o1', 'wa-1', 'CUSTOMER_IMAGE', 3, '2026-04-01T00:00:00Z', '2026-04-01T00:00:00Z')")
    conn.commit()

    t0 = datetime(2026, 4, 1, 0, 0, 0, tzinfo=timezone.utc)
    tok1 = claim(conn, 'm1', t0)
    assert tok1 is not None
    fail_result(conn, 'm1', tok1, t0 + timedelta(seconds=5), retryable=True)

    # Cannot reclaim before 30s backoff expires.
    assert claim(conn, 'm1', t0 + timedelta(seconds=20)) is None
    # Can reclaim once backoff expires.
    tok2 = claim(conn, 'm1', t0 + timedelta(seconds=40))
    assert tok2 is not None
    fail_result(conn, 'm1', tok2, t0 + timedelta(seconds=45), retryable=True)

    # Attempt 2 backoff is 60s; cannot claim at +90s, can claim at +110s.
    assert claim(conn, 'm1', t0 + timedelta(seconds=90)) is None
    tok3 = claim(conn, 'm1', t0 + timedelta(seconds=110))
    assert tok3 is not None

    # Lease expires on final attempt (attempts == max_attempts == 3) -> dead-lettered, never reclaimed.
    assert claim(conn, 'm1', t0 + timedelta(minutes=10)) is None
    row = conn.execute("SELECT status, attempts, dead_lettered_at, last_error FROM outbound_messages WHERE id='m1'").fetchone()
    assert row[0] == 'FAILED' and row[1] == 3 and row[2] is not None and 'max_attempts_reached' in row[3], row
    assert conn.execute("SELECT status FROM cards WHERE id='card-1'").fetchone()[0] == 'ISSUED'

    # Non-retryable failure immediately dead-letters on attempt 1.
    tok_img = claim(conn, 'm2', t0)
    assert tok_img is not None
    fail_result(conn, 'm2', tok_img, t0 + timedelta(seconds=2), retryable=False, error_code='META_190')
    assert claim(conn, 'm2', t0 + timedelta(hours=2)) is None
    row_img = conn.execute("SELECT status, attempts, dead_lettered_at, last_error FROM outbound_messages WHERE id='m2'").fetchone()
    assert row_img[0] == 'FAILED' and row_img[1] == 1 and row_img[2] is not None and row_img[3] == 'META_190', row_img

    conn.close()

print('outbound_backoff_and_dead_letter_ok')
