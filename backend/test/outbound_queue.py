import sqlite3
import tempfile
import threading
import uuid
from pathlib import Path

ROOT = Path(__file__).parents[1]
SCHEMA = (ROOT / 'migrations/0001_initial.sql').read_text()
MIGRATION_2 = (ROOT / 'migrations/0002_conversation_sessions.sql').read_text()
MIGRATION_3 = (ROOT / 'migrations/0003_outbound_delivery_queue.sql').read_text()
MIGRATION_4 = (ROOT / 'migrations/0004_ambiguous_delivery_quarantine.sql').read_text()
MIGRATION_5 = (ROOT / 'migrations/0005_outbound_retry_backoff.sql').read_text()
MIGRATION_6 = (ROOT / 'migrations/0006_atomic_conversation_outbox.sql').read_text()

with tempfile.TemporaryDirectory() as temp_dir:
    path = str(Path(temp_dir) / 'outbound-queue.sqlite')
    setup = sqlite3.connect(path)
    setup.executescript(SCHEMA)
    setup.executescript(MIGRATION_2)
    setup.executescript(MIGRATION_3)
    setup.executescript(MIGRATION_4)
    setup.executescript(MIGRATION_5)
    setup.executescript(MIGRATION_6)
    setup.execute("INSERT INTO categories(id, name, created_at, updated_at) VALUES ('daily', 'Daily', '2026-01-01', '2026-01-01')")
    setup.execute("INSERT INTO customers(id, provider_user_id, created_at, updated_at) VALUES ('customer-1', 'wa-1', '2026-01-01', '2026-01-01')")
    setup.execute("INSERT INTO orders(id, customer_id, category_id, payment_method_claim, status, idempotency_key, created_at, updated_at) VALUES ('order-1', 'customer-1', 'daily', 'CASH', 'ISSUED', 'key-1', '2026-01-01', '2026-01-01')")
    setup.execute("INSERT INTO outbound_messages(id, order_id, recipient_provider_user_id, kind, created_at, updated_at) VALUES ('message-1', 'order-1', 'wa-1', 'CUSTOMER_TEXT', '2026-01-01', '2026-01-01')")
    setup.commit()
    setup.close()

    barrier = threading.Barrier(8)
    results = []
    lock = threading.Lock()

    def claim(index):
        conn = sqlite3.connect(path, timeout=10, isolation_level=None)
        try:
            barrier.wait()
            conn.execute('BEGIN IMMEDIATE')
            token = f'lease-{index}-{uuid.uuid4()}'
            timestamp = f'2026-03-01T00:00:{index:02d}Z'
            claimed = conn.execute(
                """UPDATE outbound_messages
                   SET attempts=attempts+1, last_attempt_at=?, lease_token=?, lease_expires_at=?, updated_at=?
                   WHERE id='message-1' AND status='PENDING'
                     AND (lease_expires_at IS NULL OR lease_expires_at <= ?)""",
                (timestamp, token, '2026-03-01T00:05:00Z', timestamp, timestamp),
            ).rowcount
            attempt = conn.execute(
                """INSERT INTO outbound_attempts(id, outbound_message_id, attempt_no, lease_token, status, created_at)
                   SELECT ?, id, attempts, ?, 'CLAIMED', ? FROM outbound_messages
                   WHERE id='message-1' AND status='PENDING' AND lease_token=?""",
                (f'attempt-{index}-{uuid.uuid4()}', token, timestamp, token),
            ).rowcount
            conn.commit()
            with lock:
                results.append((claimed, attempt, token))
        finally:
            conn.close()

    threads = [threading.Thread(target=claim, args=(index,)) for index in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    winners = [(claimed, attempt, token) for claimed, attempt, token in results if claimed == 1 and attempt == 1]
    assert len(winners) == 1, results
    token = winners[0][2]

    complete = sqlite3.connect(path)
    complete.execute('BEGIN IMMEDIATE')
    complete.execute(
        """UPDATE outbound_messages
           SET status='SENT', provider_message_id='wamid-1', lease_token=NULL, lease_expires_at=NULL,
               updated_at='2026-03-01T00:01:00Z'
           WHERE id='message-1' AND status='PENDING' AND lease_token=?""",
        (token,),
    )
    complete.execute(
        """UPDATE outbound_attempts SET status='SENT', provider_message_id='wamid-1',
           completed_at='2026-03-01T00:01:00Z'
           WHERE outbound_message_id='message-1' AND lease_token=? AND status='CLAIMED'""",
        (token,),
    )
    complete.commit()
    status = complete.execute("SELECT status FROM outbound_messages WHERE id='message-1'").fetchone()[0]
    attempt_status = complete.execute("SELECT status FROM outbound_attempts WHERE outbound_message_id='message-1'").fetchone()[0]
    assert status == 'SENT'
    assert attempt_status == 'SENT'
    complete.close()

print('outbound_queue_concurrency_ok one_claim_one_attempt_one_sent_result')
