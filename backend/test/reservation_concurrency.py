import sqlite3
import tempfile
import threading
import uuid
from pathlib import Path

ROOT = Path(__file__).parents[1]
SCHEMA = (ROOT / 'migrations/0001_initial.sql').read_text()
MIGRATION = (ROOT / 'migrations/0002_conversation_sessions.sql').read_text()

with tempfile.NamedTemporaryFile(suffix='.sqlite') as db_file:
    path = db_file.name
    setup = sqlite3.connect(path)
    setup.executescript(SCHEMA)
    setup.executescript(MIGRATION)
    setup.execute("INSERT INTO categories(id, name, created_at, updated_at) VALUES ('daily', 'Daily', '2026-01-01', '2026-01-01')")
    setup.execute("INSERT INTO customers(id, provider_user_id, created_at, updated_at) VALUES ('customer-1', 'wa-1', '2026-01-01', '2026-01-01')")
    for index in range(3):
        setup.execute(
            "INSERT INTO cards(id, category_id, username, password_ciphertext, created_at, updated_at) VALUES (?, 'daily', ?, 'ciphertext', ?, ?)",
            (f'card-{index}', f'user-{index}', f'2026-01-0{index + 1}', f'2026-01-0{index + 1}'),
        )
    setup.commit()
    setup.close()

    barrier = threading.Barrier(8)
    results = []
    lock = threading.Lock()

    def reserve(index):
        conn = sqlite3.connect(path, timeout=10, isolation_level=None)
        try:
            barrier.wait()
            conn.execute('BEGIN IMMEDIATE')
            order_id = f'order-{index}-{uuid.uuid4()}'
            timestamp = f'2026-02-01T00:00:{index:02d}Z'
            updated = conn.execute(
                """UPDATE cards SET status='RESERVED', order_id=?, updated_at=?
                   WHERE id=(SELECT id FROM cards WHERE category_id=? AND status='AVAILABLE'
                             ORDER BY created_at ASC, id ASC LIMIT 1)
                     AND status='AVAILABLE'""",
                (order_id, timestamp, 'daily'),
            ).rowcount
            inserted = conn.execute(
                """INSERT INTO orders(id, customer_id, category_id, card_id, payment_method_claim,
                                      status, idempotency_key, created_at, updated_at)
                   SELECT ?, 'customer-1', 'daily', id, 'CASH', 'CREATED', ?, ?, ?
                   FROM cards WHERE order_id=? AND status='RESERVED' LIMIT 1""",
                (order_id, f'key-{index}', timestamp, timestamp, order_id),
            ).rowcount
            conn.commit()
            with lock:
                results.append((updated, inserted))
        finally:
            conn.close()

    threads = [threading.Thread(target=reserve, args=(index,)) for index in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    check = sqlite3.connect(path)
    reserved = check.execute("SELECT COUNT(*) FROM cards WHERE status='RESERVED'").fetchone()[0]
    orders = check.execute("SELECT COUNT(*) FROM orders").fetchone()[0]
    distinct_cards = check.execute("SELECT COUNT(DISTINCT card_id) FROM orders").fetchone()[0]
    assert reserved == orders == distinct_cards == 3, (reserved, orders, distinct_cards, results)
    assert sum(updated == 1 and inserted == 1 for updated, inserted in results) == 3
    check.close()

print('reservation_concurrency_ok 3 unique cards claimed by 8 concurrent requests')
