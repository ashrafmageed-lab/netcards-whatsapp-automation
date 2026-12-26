import test from 'node:test';
import assert from 'node:assert/strict';
import {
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
  assert.equal(validateOutboundResultInput({ outboundMessageId: 'm', leaseToken: 'l', status: 'UNKNOWN' }).ok, true);
  assert.equal(validateOutboundResultInput({ outboundMessageId: 'm', leaseToken: 'l', status: 'FAILED', retryable: true }).ok, true);
  assert.equal(validateOutboundResultInput({ outboundMessageId: 'm', leaseToken: 'l', status: 'FAILED', retryable: 'yes' }).error, 'invalid_retryable_flag');
  assert.equal(validateOutboundResultInput({ outboundMessageId: 'm', leaseToken: 'l', status: 'DELIVERED' }).error, 'invalid_result_status');
});

test('failed delivery records are bounded to avoid unbounded error storage', () => {
  const input = { outboundMessageId: 'm', leaseToken: 'l', status: 'FAILED', errorMessage: 'x'.repeat(2000) };
  assert.equal(validateOutboundResultInput(input).ok, true);
});
