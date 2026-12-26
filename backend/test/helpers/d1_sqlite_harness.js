import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const migrationPaths = [
  '../../migrations/0001_initial.sql',
  '../../migrations/0002_conversation_sessions.sql',
  '../../migrations/0003_outbound_delivery_queue.sql',
];

export function createD1Harness() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  for (const path of migrationPaths) {
    sqlite.exec(readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'));
  }

  function statement(sql, values = []) {
    return {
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
    };
  }

  const DB = {
    prepare(sql) {
      return {
        bind(...values) {
          return statement(sql, values);
        },
        async run() {
          const result = sqlite.prepare(sql).run();
          return { meta: { changes: Number(result.changes) } };
        },
        async first() {
          return sqlite.prepare(sql).get() ?? null;
        },
        async all() {
          return { results: sqlite.prepare(sql).all() };
        },
      };
    },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const item of statements) results.push(await item.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };

  sqlite.prepare(
    'INSERT INTO categories(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)',
  ).run('daily', 'Daily', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  sqlite.prepare(
    'INSERT INTO cards(id, category_id, username, password_ciphertext, plan, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('card-1', 'daily', 'user-1', 'ciphertext', 'daily', 'AVAILABLE',
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

  return { env: { DB }, sqlite };
}
