import test from 'node:test';
import assert from 'node:assert/strict';
import { applyDeliveryStatus, normalizeDeliveryStatus } from '../src/delivery_status.js';
import { normalizeWebhookEvent } from '../src/whatsapp.js';

function fakeDb(changes = 1) {
  let query;
  let bindings;
  return {
    DB: {
      prepare(sql) {
        query = sql;
        return {
          bind(...values) {
            bindings = values;
            return { run: async () => ({ meta: { changes } }) };
          },
        };
      },
    },
    get query() { return query; },
    get bindings() { return bindings; },
  };
}

test('normalizes an official delivered status without exposing unrelated fields', () => {
  const result = normalizeDeliveryStatus({
    id: 'wamid.outbound-1',
    status: 'delivered',
    timestamp: '1797804000',
    recipient_id: '201000000000',
  });
  assert.deepEqual(result, {
    providerMessageId: 'wamid.outbound-1',
    status: 'DELIVERED',
    recipientProviderUserId: '201000000000',
    timestamp: '2026-12-20T22:00:00.000Z',
    errorCode: null,
    errorMessage: null,
  });
});

test('normalizes a bounded provider failure and ignores unsupported statuses', () => {
  const failed = normalizeDeliveryStatus({
    id: 'wamid.outbound-2',
    status: 'failed',
    errors: [{ code: 131026, title: 'Message undeliverable', message: 'provider detail' }],
  });
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.errorCode, '131026');
  assert.equal(failed.errorMessage, 'Message undeliverable');
  assert.equal(normalizeDeliveryStatus({ id: 'wamid.outbound-2', status: 'held' }), null);
  assert.equal(normalizeDeliveryStatus({ id: 'wamid.outbound-2', status: 'failed', timestamp: 'bad' }).timestamp, null);
  assert.doesNotThrow(() => normalizeDeliveryStatus({ id: 'wamid.outbound-2', status: 'failed', timestamp: '9999999999999' }));
  assert.equal(normalizeDeliveryStatus({ id: 'wamid.outbound-2', status: 'failed', timestamp: '9999999999999' }).timestamp, null);
});

test('normalizes status webhooks with provider message id and delivery details', async () => {
  const payload = {
    object: 'whatsapp_business_account',
    entry: [{ id: 'entry-1', changes: [{ field: 'messages', value: {
      statuses: [{ id: 'wamid.outbound-3', status: 'read', timestamp: '1797804000', recipient_id: '201000000000' }],
    } }] }],
  };
  const event = await normalizeWebhookEvent(payload);
  assert.equal(event.providerEventId, 'status:wamid.outbound-3:read');
  assert.equal(event.eventType, 'status.read');
  assert.equal(event.deliveryStatus.providerMessageId, 'wamid.outbound-3');
  assert.equal(event.deliveryStatus.status, 'READ');
});

test('applies delivery status by provider message id and preserves monotonic guards', async () => {
  const env = fakeDb(1);
  const result = await applyDeliveryStatus({
    deliveryStatus: {
      providerMessageId: 'wamid.outbound-4',
      status: 'FAILED',
      errorCode: '131026',
      errorMessage: 'undeliverable',
    },
  }, env, '2026-12-20T22:10:00.000Z');
  assert.equal(result.kind, 'updated');
  assert.match(env.query, /status NOT IN \('DELIVERED', 'READ'\)/);
  assert.ok(env.query.includes("WHEN ? = 'SENT' AND status NOT IN ('FAILED', 'DELIVERED', 'READ') THEN 'SENT'"));
  assert.equal(env.bindings.at(-1), 'wamid.outbound-4');
  assert.equal(env.bindings[5], '131026: undeliverable');
});

test('does not claim a missing outbound message', async () => {
  const env = fakeDb(0);
  const result = await applyDeliveryStatus({
    providerMessageId: 'wamid.unknown',
    status: 'READ',
  }, env);
  assert.equal(result.kind, 'not_found');
});
