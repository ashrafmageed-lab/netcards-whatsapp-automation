import json
import os
import sqlite3
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).parents[1]
MIGRATIONS = [
    'backend/migrations/0001_initial.sql',
    'backend/migrations/0002_conversation_sessions.sql',
    'backend/migrations/0003_outbound_delivery_queue.sql',
    'backend/migrations/0004_outbound_retry_backoff.sql',
]
SCRIPT = ROOT / 'scripts/backup_restore.mjs'


def table_counts(db_path):
    conn = sqlite3.connect(db_path)
    try:
        integrity = conn.execute('PRAGMA integrity_check').fetchone()[0]
        assert integrity == 'ok', integrity
        schema_version = conn.execute("SELECT value FROM schema_metadata WHERE key='schema_version'").fetchone()[0]
        counts = {
            table: conn.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0]
            for table in ('categories', 'cards', 'customers', 'orders', 'outbound_messages', 'audit_logs')
        }
        return schema_version, counts
    finally:
        conn.close()


with tempfile.TemporaryDirectory(prefix='netcards-drill-') as tmp:
    tmp_dir = Path(tmp)
    source_db = tmp_dir / 'source.sqlite'
    backup_file = tmp_dir / 'backup.enc'
    manifest_file = tmp_dir / 'backup.manifest.json'
    restored_db = tmp_dir / 'restored.sqlite'

    conn = sqlite3.connect(source_db)
    for migration in MIGRATIONS:
        conn.executescript((ROOT / migration).read_text())
    conn.execute("INSERT INTO categories(id, name, created_at, updated_at) VALUES ('daily', 'Daily', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO customers(id, provider_user_id, created_at, updated_at) VALUES ('cust-1', '201000000000', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO cards(id, category_id, username, password_ciphertext, status, order_id, created_at, updated_at) VALUES ('card-1', 'daily', 'u1', 'v1:k1:cipher', 'ISSUED', 'ord-1', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO orders(id, customer_id, category_id, card_id, payment_method_claim, status, idempotency_key, created_at, updated_at) VALUES ('ord-1', 'cust-1', 'daily', 'card-1', 'CASH', 'ISSUED', 'idem-1', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO outbound_messages(id, order_id, recipient_provider_user_id, kind, status, created_at, updated_at) VALUES ('msg-1', 'ord-1', '201000000000', 'CUSTOMER_TEXT', 'PENDING', '2026-01-01', '2026-01-01')")
    conn.execute("INSERT INTO audit_logs(actor_type, actor_id, action, entity_type, entity_id, created_at) VALUES ('ADMIN', 'drill', 'ORDER_ISSUED', 'ORDER', 'ord-1', '2026-01-01')")
    conn.commit()
    conn.close()

    env = {**os.environ, 'BACKUP_PASSPHRASE': 'drill-only-passphrase-not-a-real-secret'}

    # 1. Create encrypted backup + manifest.
    subprocess.run(
        ['node', str(SCRIPT), 'backup', '--db', str(source_db), '--out', str(backup_file), '--manifest', str(manifest_file)],
        env=env,
        check=True,
        capture_output=True,
    )
    assert backup_file.exists() and manifest_file.exists()
    # Backup must not expose plaintext card username/ciphertext.
    raw_backup = backup_file.read_bytes()
    assert b'v1:k1:cipher' not in raw_backup
    manifest = json.loads(manifest_file.read_text())
    assert manifest['schemaVersion'] == '4', manifest

    # 2. Wrong passphrase must fail cleanly.
    bad_env = {**os.environ, 'BACKUP_PASSPHRASE': 'wrong-passphrase-12345'}
    bad_res = subprocess.run(
        ['node', str(SCRIPT), 'restore', '--backup', str(backup_file), '--manifest', str(manifest_file), '--out', str(tmp_dir / 'bad.sqlite')],
        env=bad_env,
        capture_output=True,
    )
    assert bad_res.returncode != 0

    # 3. Restore into isolated DB and verify integrity and exact row counts.
    subprocess.run(
        ['node', str(SCRIPT), 'restore', '--backup', str(backup_file), '--manifest', str(manifest_file), '--out', str(restored_db)],
        env=env,
        check=True,
        capture_output=True,
    )
    assert table_counts(source_db) == table_counts(restored_db)

    # 4. Tampered backup must be rejected by checksum check.
    tampered_file = tmp_dir / 'tampered.enc'
    tampered_bytes = bytearray(raw_backup)
    tampered_bytes[-1] ^= 0xFF
    tampered_file.write_bytes(tampered_bytes)
    tamper_res = subprocess.run(
        ['node', str(SCRIPT), 'restore', '--backup', str(tampered_file), '--manifest', str(manifest_file), '--out', str(tmp_dir / 'tampered.sqlite')],
        env=env,
        capture_output=True,
    )
    assert tamper_res.returncode != 0

print('restore_drill_ok schema_v4_encrypted_verified_tamper_rejected')
