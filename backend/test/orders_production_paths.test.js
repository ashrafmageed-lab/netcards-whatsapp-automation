import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmOrder, reserveCard } from '../src/orders.js';
import { createD1Harness, seedAvailableCard } from './helpers/d1_sqlite_harness.js';

const reservation = {
  customerId: 'customer-1',
  categoryId: 'daily',
  paymentMethodClaim: 'CASH',
  idempotencyKey: 'request-1',
};

test('production reserveCard preserves idempotency and rejects a second request after stock is reserved', async () => {
  const { env, sqlite } = createD1Harness({ includeIssuedOrder: false });
  seedAvailableCard(sqlite);

  const created = await reserveCard(reservation, env, '2026-04-01T00:00:00.000Z');
  assert.equal(created.kind, 'created');
  assert.ok(created.order.card_id);

  const repeated = await reserveCard(reservation, env, '2026-04-01T00:01:00.000Z');
  assert.equal(repeated.kind, 'existing');
  assert.equal(repeated.order.id, created.order.id);

  const conflicting = await reserveCard({
    ...reservation,
    paymentMethodClaim: 'VODAFONE_CASH',
  }, env, '2026-04-01T00:02:00.000Z');
  assert.equal(conflicting.kind, 'idempotency_conflict');

  const secondRequest = await reserveCard({
    ...reservation,
    idempotencyKey: 'request-2',
  }, env, '2026-04-01T00:03:00.000Z');
  assert.equal(secondRequest.kind, 'out_of_stock');

  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM orders').get().count, 1);
  assert.equal(sqlite.prepare("SELECT status FROM cards WHERE id = 'card-1'").get().status, 'RESERVED');
  sqlite.close();
});

test('production reserveCard selects a random whole card record and keeps its fields linked by card ID', async () => {
  const { env, sqlite } = createD1Harness({ includeIssuedOrder: false });
  const expected = new Map();
  for (const [id, username, ciphertext, plan, createdAt] of [
    ['card-oldest', 'user-oldest', 'cipher-oldest', 'plan-oldest', '2026-01-01T00:00:00.000Z'],
    ['card-middle', 'user-middle', 'cipher-middle', 'plan-middle', '2026-01-02T00:00:00.000Z'],
    ['card-newest', 'user-newest', 'cipher-newest', 'plan-newest', '2026-01-03T00:00:00.000Z'],
  ]) {
    expected.set(id, { id, username, password_ciphertext: ciphertext, plan });
    sqlite.prepare(`
      INSERT INTO cards(id, category_id, username, password_ciphertext, plan, status, created_at, updated_at)
      VALUES (?, 'daily', ?, ?, ?, 'AVAILABLE', ?, ?)
    `).run(id, username, ciphertext, plan, createdAt, createdAt);
  }

  const preparedSql = [];
  const originalPrepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql) => {
    preparedSql.push(sql);
    return originalPrepare(sql);
  };

  const reserved = await reserveCard(reservation, env, '2026-04-01T00:00:00.000Z');
  assert.equal(reserved.kind, 'created');
  assert.equal(preparedSql.some((sql) => /ORDER BY RANDOM\(\)/i.test(sql)), true);

  const selectedRecord = sqlite.prepare(
    'SELECT id, username, password_ciphertext, plan FROM cards WHERE id = ?',
  ).get(reserved.order.card_id);
  assert.deepEqual({ ...selectedRecord }, expected.get(reserved.order.card_id));
  assert.equal(sqlite.prepare(
    'SELECT card_id FROM orders WHERE id = ?',
  ).get(reserved.order.id).card_id, selectedRecord.id);
  sqlite.close();
});

test('production confirmOrder issues the reserved card and enqueues exactly one text and image message', async () => {
  const { env, sqlite } = createD1Harness({ includeIssuedOrder: false });
  seedAvailableCard(sqlite);

  const reserved = await reserveCard(reservation, env, '2026-04-01T00:00:00.000Z');
  assert.equal(reserved.kind, 'created');
  sqlite.prepare(`
    INSERT INTO conversation_sessions(
      customer_id, state, selected_category_id, payment_method_claim, expires_at, updated_at, revision, last_event_id
    ) VALUES ('customer-1', 'CONFIRM', 'daily', 'CASH', '2026-04-01T01:00:00.000Z',
      '2026-04-01T00:00:00.000Z', 4, 'event-before-confirm')
  `).run();

  const confirmed = await confirmOrder(
    { orderId: reserved.order.id },
    env,
    '2026-04-01T00:01:00.000Z',
  );
  assert.equal(confirmed.kind, 'confirmed');
  assert.equal(sqlite.prepare('SELECT status FROM orders WHERE id = ?').get(reserved.order.id).status, 'ISSUED');
  assert.equal(sqlite.prepare('SELECT status FROM cards WHERE id = ?').get(reserved.order.card_id).status, 'ISSUED');
  const completedSession = sqlite.prepare(
    'SELECT state, revision, last_event_id FROM conversation_sessions WHERE customer_id = ?',
  ).get('customer-1');
  assert.deepEqual({ ...completedSession }, { state: 'COMPLETED', revision: 5, last_event_id: null });

  const repeated = await confirmOrder(
    { orderId: reserved.order.id },
    env,
    '2026-04-01T00:02:00.000Z',
  );
  assert.equal(repeated.kind, 'already_issued');
  assert.equal(
    sqlite.prepare('SELECT COUNT(*) AS count FROM outbound_messages WHERE order_id = ?').get(reserved.order.id).count,
    2,
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS count FROM outbound_messages WHERE order_id = ? AND kind = 'CUSTOMER_TEXT'").get(reserved.order.id).count,
    1,
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS count FROM outbound_messages WHERE order_id = ? AND kind = 'CUSTOMER_IMAGE'").get(reserved.order.id).count,
    1,
  );
  sqlite.close();
});
