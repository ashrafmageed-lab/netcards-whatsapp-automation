import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1Harness } from './helpers/d1_sqlite_harness.js';
import {
  claimOutboundMessage,
  enqueueOutboundMessages,
  recordOutboundResult,
} from '../src/outbound.js';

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


test('production result recording leaves the message unchanged when its matching claimed attempt is missing', async () => {
  const { env, sqlite } = createD1Harness();
  const timestamp = '2026-04-01T00:00:00.000Z';
  await enqueueOutboundMessages('order-1', env, timestamp);
  const message = sqlite.prepare(
    "SELECT id FROM outbound_messages WHERE order_id = 'order-1' AND kind = 'CUSTOMER_TEXT'",
  ).get();

  const claimed = await claimOutboundMessage({ outboundMessageId: message.id }, env, timestamp);
  assert.equal(claimed.kind, 'claimed');
  const leaseToken = claimed.message.lease_token;
  sqlite.prepare(
    'DELETE FROM outbound_attempts WHERE outbound_message_id = ? AND lease_token = ?',
  ).run(message.id, leaseToken);

  const result = await recordOutboundResult({
    outboundMessageId: message.id,
    leaseToken,
    status: 'SENT',
    providerMessageId: 'wamid-atomicity-test',
  }, env, '2026-04-01T00:01:00.000Z');

  assert.deepEqual(result, { kind: 'lease_lost' });
  const messageState = sqlite.prepare(
    'SELECT status, lease_token, lease_expires_at, provider_message_id, updated_at FROM outbound_messages WHERE id = ?',
  ).get(message.id);
  assert.deepEqual({ ...messageState }, {
    status: 'PENDING',
    lease_token: leaseToken,
    lease_expires_at: '2026-04-01T00:05:00.000Z',
    provider_message_id: null,
    updated_at: timestamp,
  });
  sqlite.close();
});

test('production result recording leaves both records unchanged when the attempt lease is mismatched', async () => {
  const { env, sqlite } = createD1Harness();
  const timestamp = '2026-04-01T00:00:00.000Z';
  await enqueueOutboundMessages('order-1', env, timestamp);
  const message = sqlite.prepare(
    "SELECT id FROM outbound_messages WHERE order_id = 'order-1' AND kind = 'CUSTOMER_TEXT'",
  ).get();

  const claimed = await claimOutboundMessage({ outboundMessageId: message.id }, env, timestamp);
  assert.equal(claimed.kind, 'claimed');
  const leaseToken = claimed.message.lease_token;
  sqlite.prepare(
    "UPDATE outbound_attempts SET lease_token = 'different-lease' WHERE outbound_message_id = ? AND lease_token = ?",
  ).run(message.id, leaseToken);

  const result = await recordOutboundResult({
    outboundMessageId: message.id,
    leaseToken,
    status: 'FAILED',
    retryable: true,
    errorCode: 'HTTP_429',
  }, env, '2026-04-01T00:01:00.000Z');

  assert.deepEqual(result, { kind: 'lease_lost' });
  const messageState = sqlite.prepare(
    'SELECT status, lease_token, provider_message_id, updated_at FROM outbound_messages WHERE id = ?',
  ).get(message.id);
  assert.deepEqual({ ...messageState }, {
    status: 'PENDING',
    lease_token: leaseToken,
    provider_message_id: null,
    updated_at: timestamp,
  });
  const attemptState = sqlite.prepare(
    'SELECT status, lease_token, completed_at FROM outbound_attempts WHERE outbound_message_id = ?',
  ).get(message.id);
  assert.deepEqual({ ...attemptState }, {
    status: 'CLAIMED',
    lease_token: 'different-lease',
    completed_at: null,
  });
  sqlite.close();
});
