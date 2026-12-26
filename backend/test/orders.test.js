import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmOrder, reserveCard, validateConfirmationInput, validateReservationInput } from '../src/orders.js';

const valid = {
  customerId: 'customer-1',
  categoryId: 'daily',
  paymentMethodClaim: 'CASH',
  idempotencyKey: 'wa:event-1',
};

test('accepts a complete reservation request', () => {
  assert.deepEqual(validateReservationInput(valid), { ok: true });
});

test('rejects missing identifiers and unsupported payment declarations', () => {
  assert.equal(validateReservationInput({ ...valid, customerId: '' }).ok, false);
  assert.equal(validateReservationInput({ ...valid, paymentMethodClaim: 'PAID' }).error, 'invalid_payment_method_claim');
  assert.equal(validateReservationInput({ ...valid, idempotencyKey: 'x'.repeat(201) }).error, 'idempotency_key_too_long');
});

test('does not accept a payment claim as proof of payment', () => {
  assert.equal(validateReservationInput({ ...valid, paymentMethodClaim: 'CASH' }).ok, true);
  assert.equal(validateReservationInput({ ...valid, paymentMethodClaim: 'PAID' }).ok, false);
});

test('confirmation requires an order identifier', () => {
  assert.deepEqual(validateConfirmationInput({ orderId: 'order-1' }), { ok: true });
  assert.equal(validateConfirmationInput({ orderId: '' }).error, 'invalid_order_id');
  assert.equal(validateConfirmationInput({}).ok, false);
});

test('reserveCard includes ORDER_RESERVED audit log in the same atomic batch', async () => {
  let batchStatements = [];
  const env = {
    DB: {
      prepare(sql) {
        return {
          sql,
          bind() {
            return {
              sql,
              first: async () => (sql.includes('WHERE id = ?') ? { id: 'order-1', status: 'CREATED' } : null),
            };
          },
        };
      },
      async batch(statements) {
        batchStatements = statements;
        return [{ meta: { changes: 1 } }, { meta: { changes: 1 } }, { meta: { changes: 1 } }];
      },
    },
  };

  const result = await reserveCard(valid, env, '2026-12-26T10:00:00.000Z');
  assert.equal(result.kind, 'created');
  assert.equal(batchStatements.length, 3);
  assert.match(batchStatements[2].sql, /INSERT INTO audit_logs/);
  assert.match(batchStatements[2].sql, /ORDER_RESERVED/);
});

test('reserveCard handles concurrent UNIQUE constraint race on idempotency_key', async () => {
  let idempotencyReads = 0;
  const racedOrder = {
    id: 'order-existing',
    customer_id: valid.customerId,
    category_id: valid.categoryId,
    card_id: 'card-1',
    payment_method_claim: valid.paymentMethodClaim,
    status: 'CREATED',
    created_at: '2026-12-26T10:00:00.000Z',
  };
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind() {
            return {
              first: async () => {
                if (sql.includes('WHERE idempotency_key = ?')) {
                  idempotencyReads += 1;
                  return idempotencyReads === 1 ? null : racedOrder;
                }
                return null;
              },
            };
          },
        };
      },
      async batch() {
        throw new Error('UNIQUE constraint failed: orders.idempotency_key');
      },
    },
  };

  const same = await reserveCard(valid, env, '2026-12-26T10:00:00.000Z');
  assert.equal(same.kind, 'existing');
  assert.equal(same.order.id, 'order-existing');

  idempotencyReads = 0;
  const conflict = await reserveCard({ ...valid, categoryId: 'weekly' }, env, '2026-12-26T10:00:00.000Z');
  assert.equal(conflict.kind, 'idempotency_conflict');
});

test('confirmOrder enqueues ADMIN_NOTIFICATION atomically only when ADMIN_WA_ID is set', async () => {
  async function runConfirm(adminWaId) {
    let reads = 0;
    let statements = [];
    const env = {
      ADMIN_WA_ID: adminWaId,
      DB: {
        prepare(sql) {
          return {
            sql,
            bind() {
              return {
                sql,
                first: async () => {
                  reads += 1;
                  return { id: 'order-1', status: reads === 1 ? 'CREATED' : 'ISSUED' };
                },
              };
            },
          };
        },
        async batch(batch) {
          statements = batch;
          return batch.map(() => ({ meta: { changes: 1 } }));
        },
      },
    };
    const res = await confirmOrder({ orderId: 'order-1' }, env, '2026-12-26T10:00:00.000Z');
    assert.equal(res.kind, 'confirmed');
    return statements;
  }

  const withoutAdmin = await runConfirm('');
  assert.equal(withoutAdmin.length, 6);
  const withAdmin = await runConfirm('201111111111');
  assert.equal(withAdmin.length, 7);
  assert.match(withAdmin[6].sql, /ADMIN_NOTIFICATION/);
});
