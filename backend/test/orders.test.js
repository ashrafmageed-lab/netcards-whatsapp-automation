import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConfirmationInput, validateReservationInput } from '../src/orders.js';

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
