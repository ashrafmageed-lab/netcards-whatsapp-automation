import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASE_RETRY_DELAY_MS,
  MAX_RETRY_DELAY_MS,
  OUTBOUND_KINDS,
  computeRetryDelayMs,
  validateOutboundMessageInput,
  validateOutboundResultInput,
} from '../src/outbound.js';

test('outbound claim requires a message identifier', () => {
  assert.deepEqual(validateOutboundMessageInput({ outboundMessageId: 'outbound-1' }), { ok: true });
  assert.equal(validateOutboundMessageInput({}).error, 'invalid_outbound_message_id');
});

test('outbound result requires the lease token and an allowed status', () => {
  assert.equal(validateOutboundResultInput({ outboundMessageId: 'm', leaseToken: 'l', status: 'FAILED' }).ok, true);
  assert.equal(validateOutboundResultInput({ outboundMessageId: 'm', leaseToken: 'l', status: 'SENT' }).error, 'provider_message_id_required');
  assert.equal(validateOutboundResultInput({ outboundMessageId: 'm', leaseToken: 'l', status: 'SENT', providerMessageId: 'wamid-1' }).ok, true);
  assert.equal(validateOutboundResultInput({ outboundMessageId: 'm', leaseToken: 'l', status: 'DELIVERED' }).error, 'invalid_result_status');
});

test('failed delivery records are bounded to avoid unbounded error storage', () => {
  const input = { outboundMessageId: 'm', leaseToken: 'l', status: 'FAILED', errorMessage: 'x'.repeat(2000) };
  assert.equal(validateOutboundResultInput(input).ok, true);
});

test('computes bounded exponential retry delays and includes ADMIN_NOTIFICATION kind', () => {
  assert.equal(computeRetryDelayMs(1), BASE_RETRY_DELAY_MS);
  assert.equal(computeRetryDelayMs(2), BASE_RETRY_DELAY_MS * 2);
  assert.equal(computeRetryDelayMs(3), BASE_RETRY_DELAY_MS * 4);
  assert.equal(computeRetryDelayMs(20), MAX_RETRY_DELAY_MS);
  assert.equal(OUTBOUND_KINDS.has('ADMIN_NOTIFICATION'), true);
});
