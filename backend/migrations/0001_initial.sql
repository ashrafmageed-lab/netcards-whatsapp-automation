-- NetCards WhatsApp Automation - initial schema
-- Card passwords are stored as ciphertext, never plaintext.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color_argb INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY,
  category_id TEXT NOT NULL REFERENCES categories(id),
  username TEXT NOT NULL,
  password_ciphertext TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'AVAILABLE'
    CHECK (status IN ('AVAILABLE', 'RESERVED', 'ISSUED', 'DELIVERY_PENDING', 'DELIVERED', 'DELIVERY_FAILED', 'TRASH')),
  order_id TEXT UNIQUE,
  issued_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (category_id, username COLLATE NOCASE)
);

CREATE INDEX IF NOT EXISTS idx_cards_category_status
  ON cards(category_id, status);
CREATE INDEX IF NOT EXISTS idx_cards_status_created
  ON cards(status, created_at, id);

CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  provider_user_id TEXT NOT NULL UNIQUE,
  wa_id TEXT,
  display_name TEXT,
  last_seen_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_sessions (
  customer_id TEXT PRIMARY KEY REFERENCES customers(id),
  state TEXT NOT NULL DEFAULT 'START',
  selected_category_id TEXT REFERENCES categories(id),
  payment_method_claim TEXT,
  expires_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  category_id TEXT NOT NULL REFERENCES categories(id),
  card_id TEXT UNIQUE REFERENCES cards(id),
  payment_method_claim TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'CREATED'
    CHECK (status IN ('CREATED', 'ISSUED', 'DELIVERY_PENDING', 'DELIVERED', 'DELIVERY_FAILED', 'CANCELLED')),
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_customer_created
  ON orders(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_status_created
  ON orders(status, created_at);

CREATE TABLE IF NOT EXISTS message_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_event_id TEXT NOT NULL UNIQUE,
  payload_hash TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  processed_at TEXT,
  status TEXT NOT NULL DEFAULT 'RECEIVED'
    CHECK (status IN ('RECEIVED', 'PROCESSING', 'PROCESSED', 'FAILED')),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outbound_messages (
  id TEXT PRIMARY KEY,
  order_id TEXT REFERENCES orders(id),
  recipient_provider_user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('CUSTOMER_TEXT', 'CUSTOMER_IMAGE', 'ADMIN_NOTIFICATION')),
  template_name TEXT,
  provider_message_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_outbound_status_created
  ON outbound_messages(status, created_at);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_type TEXT NOT NULL,
  actor_id TEXT,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  details_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_settings (
  key TEXT PRIMARY KEY,
  value_ciphertext TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schema_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO schema_metadata(key, value)
VALUES ('schema_version', '1');
