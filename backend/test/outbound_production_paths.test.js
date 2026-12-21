import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  claimOutboundMessage,
  enqueueOutboundMessages,
  recordOutboundResult,
} from '../src/outbound.js';

const migrationPaths = [
  '../migrations/0001_initial.sql',
  '../migrations/0002_conversation_sessions.sql',
  '../migrations/0003_outbound_delivery_queue.sql',
  '../migrations/0004_ambiguous_delivery_quarantine.sql',
];

function createD1Harness() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  for (const path of migrationPaths) {
    sqlite.exec(readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'));
  }

  const DB = {
    prepare(sql) {
      return {
        bind(...values) {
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
        },
      };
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
  sqlite.prepare(`
    INSERT INTO customers(id, provider_user_id, created_at, updated_at)
    VALUES ('customer-1', 'wa-user-1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
  `).run();
  sqlite.prepare(`
    INSERT INTO orders(id, customer_id, category_id, payment_method_claim, status,
      idempotency_key, created_at, updated_at)
    VALUES ('order-1', 'customer-1', 'daily', 'CASH', 'ISSUED', 'idempotency-1',
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
  `).run();

  return {
    env: { DB },
    sqlite,
  };
}

test('production enqueue, claim, and UNKNOWN result quarantine use the actual D1 functions', async () => {
  const { env, sqlite } = createD1Harness();
  const timestamp = '2026-04-01T00:00:00.000Z';

  const enqueued = await enqueueOutboundMessages('order-1', env, timestamp);
  assert.equal(enqueued.queued, 2);

  const textMessage = sqlite.prepare(
    "SELECT id FROM outbound_messages WHERE order_id = 'order-1' AND kind = 'CUSTOMER_TEXT'",
  ).get();
  assert.ok(textMessage);

  const claimed = await claimOutboundMessage(
    { outboundMessageId: textMessage.id },
    env,
    timestamp,
  );
  assert.equal(claimed.kind, 'claimed');

  const concurrentClaim = await claimOutboundMessage(
    { outboundMessageId: textMessage.id },
    env,
    '2026-04-01T00:01:00.000Z',
  );
  assert.equal(concurrentClaim.kind, 'not_claimed');

  const recorded = await recordOutboundResult({
    outboundMessageId: textMessage.id,
    leaseToken: claimed.message.lease_token,
    status: 'UNKNOWN',
    errorCode: 'NETWORK_TIMEOUT',
    errorMessage: 'provider outcome could not be confirmed',
  }, env, '2026-04-01T00:02:00.000Z');
  assert.deepEqual(recorded, { kind: 'recorded', status: 'UNKNOWN' });

  const messageState = sqlite.prepare(
    'SELECT status, delivery_uncertain, retryable, lease_token, attempts FROM outbound_messages WHERE id = ?',
  ).get(textMessage.id);
  assert.deepEqual({ ...messageState }, {
    status: 'FAILED',
    delivery_uncertain: 1,
    retryable: 0,
    lease_token: null,
    attempts: 1,
  });

  const retry = await claimOutboundMessage(
    { outboundMessageId: textMessage.id },
    env,
    '2026-04-01T00:10:00.000Z',
  );
  assert.equal(retry.kind, 'not_claimed');
  sqlite.close();
});

test('production result recording permits only explicitly retryable FAILED messages to be claimed again', async () => {
  const { env, sqlite } = createD1Harness();
  const timestamp = '2026-04-01T00:00:00.000Z';
  await enqueueOutboundMessages('order-1', env, timestamp);
  const message = sqlite.prepare(
    "SELECT id FROM outbound_messages WHERE order_id = 'order-1' AND kind = 'CUSTOMER_TEXT'",
  ).get();

  const firstClaim = await claimOutboundMessage({ outboundMessageId: message.id }, env, timestamp);
  assert.equal(firstClaim.kind, 'claimed');
  const failed = await recordOutboundResult({
    outboundMessageId: message.id,
    leaseToken: firstClaim.message.lease_token,
    status: 'FAILED',
    retryable: true,
    errorCode: 'HTTP_429',
  }, env, '2026-04-01T00:01:00.000Z');
  assert.deepEqual(failed, { kind: 'recorded', status: 'FAILED' });

  const secondClaim = await claimOutboundMessage(
    { outboundMessageId: message.id },
    env,
    '2026-04-01T00:02:00.000Z',
  );
  assert.equal(secondClaim.kind, 'claimed');
  assert.equal(secondClaim.message.attempts, 2);
  sqlite.close();
});

test('production claim quarantines an expired in-flight lease instead of reclaiming it', async () => {
  const { env, sqlite } = createD1Harness();
  const timestamp = '2026-04-01T00:00:00.000Z';
  await enqueueOutboundMessages('order-1', env, timestamp);
  const message = sqlite.prepare(
    "SELECT id FROM outbound_messages WHERE order_id = 'order-1' AND kind = 'CUSTOMER_TEXT'",
  ).get();

  const firstClaim = await claimOutboundMessage({ outboundMessageId: message.id }, env, timestamp);
  assert.equal(firstClaim.kind, 'claimed');

  const afterExpiry = await claimOutboundMessage(
    { outboundMessageId: message.id },
    env,
    '2026-04-01T00:06:00.000Z',
  );
  assert.equal(afterExpiry.kind, 'not_claimed');

  const state = sqlite.prepare(
    'SELECT status, delivery_uncertain, retryable, attempts, lease_token, last_error FROM outbound_messages WHERE id = ?',
  ).get(message.id);
  assert.deepEqual({ ...state }, {
    status: 'FAILED',
    delivery_uncertain: 1,
    retryable: 0,
    attempts: 1,
    lease_token: null,
    last_error: 'delivery_outcome_unknown_after_lease_expiry',
  });

  const attempt = sqlite.prepare(
    'SELECT status, delivery_uncertain, retryable, error_code FROM outbound_attempts WHERE outbound_message_id = ?',
  ).get(message.id);
  assert.deepEqual({ ...attempt }, {
    status: 'FAILED',
    delivery_uncertain: 1,
    retryable: 0,
    error_code: 'LEASE_EXPIRED',
  });
  sqlite.close();
});
