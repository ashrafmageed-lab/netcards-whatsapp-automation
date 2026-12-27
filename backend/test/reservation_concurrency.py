import sqlite3
import tempfile
import threading
import uuid
from pathlib import Path

ROOT = Path(__file__).parents[1]
SCHEMA = (ROOT / 'migrations/0001_initial.sql').read_text()
MIGRATION = (ROOT / 'migrations/0002_conversation_sessions.sql').read_text()

with tempfile.TemporaryDirectory() as temp_dir:
    path = str(Path(temp_dir) / 'reservation-concurrency.sqlite')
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
                             ORDER BY RANDOM() LIMIT 1)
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

    confirm_barrier = threading.Barrier(8)
    confirm_results = []
    confirm_lock = threading.Lock()
    target_conn = sqlite3.connect(path)
    try:
        target_order = target_conn.execute(
            "SELECT id FROM orders ORDER BY id LIMIT 1"
        ).fetchone()[0]
    finally:
        target_conn.close()

    def confirm(index):
        conn = sqlite3.connect(path, timeout=10, isolation_level=None)
        try:
            confirm_barrier.wait()
            conn.execute('BEGIN IMMEDIATE')
            timestamp = f'2026-02-02T00:00:{index:02d}Z'
            card_changed = conn.execute(
                """UPDATE cards SET status='ISSUED', issued_at=?, updated_at=?
                   WHERE id=(SELECT card_id FROM orders WHERE id=? AND status='CREATED')
                     AND status='RESERVED' AND order_id=?""",
                (timestamp, timestamp, target_order, target_order),
            ).rowcount
            order_changed = conn.execute(
                """UPDATE orders SET status='ISSUED', updated_at=?
                   WHERE id=? AND status='CREATED'
                     AND card_id=(SELECT id FROM cards WHERE order_id=? AND status='ISSUED')""",
                (timestamp, target_order, target_order),
            ).rowcount
            conn.commit()
            with confirm_lock:
                confirm_results.append((card_changed, order_changed))
        finally:
            conn.close()

    confirm_threads = [threading.Thread(target=confirm, args=(index,)) for index in range(8)]
    for thread in confirm_threads:
        thread.start()
    for thread in confirm_threads:
        thread.join()

    check = sqlite3.connect(path)
    issued = check.execute(
        "SELECT COUNT(*) FROM orders WHERE id=? AND status='ISSUED'", (target_order,)
    ).fetchone()[0]
    issued_card = check.execute(
        "SELECT COUNT(*) FROM cards WHERE order_id=? AND status='ISSUED'", (target_order,)
    ).fetchone()[0]
    assert issued == issued_card == 1, (issued, issued_card, confirm_results)
    assert sum(card == 1 and order == 1 for card, order in confirm_results) == 1
    check.close()

print('reservation_and_confirmation_concurrency_ok')
