import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const migrationPaths = [
  '../../migrations/0001_initial.sql',
  '../../migrations/0002_conversation_sessions.sql',
  '../../migrations/0003_outbound_delivery_queue.sql',
  '../../migrations/0004_ambiguous_delivery_quarantine.sql',
  '../../migrations/0005_outbound_retry_backoff.sql',
  '../../migrations/0006_atomic_conversation_outbox.sql',
];

export function createD1Harness({ includeIssuedOrder = true, includeCustomer = true } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  for (const path of migrationPaths) {
    sqlite.exec(readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'));
  }

  const DB = {
    prepare(sql) {
      const createStatement = (values = []) => ({
        bind(...nextValues) {
          return createStatement(nextValues);
        },
        async run() {
          const result = sqlite.prepare(sql).run(...values);
          return { meta: { changes: Number(result.changes) } };
        },
        async first() {
          return sqlite.prepare(sql).get(...values) ?? null;
        },
        async all() {
          return { results: sqlite.prepare(sql).all(...values) };
        },
      });
      return createStatement();
    },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };

  sqlite.prepare(`
    INSERT INTO categories(id, name, created_at, updated_at)
    VALUES ('daily', 'Daily', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
  `).run();

  if (includeCustomer) {
    sqlite.prepare(`
      INSERT INTO customers(id, provider_user_id, created_at, updated_at)
      VALUES ('customer-1', 'wa-user-1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    `).run();
  }

  if (includeIssuedOrder) {
    if (!includeCustomer) throw new Error('includeIssuedOrder_requires_includeCustomer');
    sqlite.prepare(`
      INSERT INTO orders(id, customer_id, category_id, payment_method_claim, status,
        idempotency_key, created_at, updated_at)
      VALUES ('order-1', 'customer-1', 'daily', 'CASH', 'ISSUED', 'idempotency-1',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    `).run();
  }

  return { env: { DB }, sqlite };
}

export function seedAvailableCard(sqlite, id = 'card-1') {
  sqlite.prepare(`
    INSERT INTO cards(id, category_id, username, password_ciphertext, plan, status, created_at, updated_at)
    VALUES (?, 'daily', 'user-1', 'ciphertext', 'daily', 'AVAILABLE',
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
  `).run(id);
}
