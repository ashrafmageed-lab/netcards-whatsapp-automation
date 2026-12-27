import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import worker from '../src/index.js';
import { createD1Harness } from './helpers/d1_sqlite_harness.js';
import { commitConversationEvent } from '../src/conversation_transaction.js';

const incomingMessage = {
  object: 'whatsapp_business_account',
  entry: [{
    id: 'entry-1',
    changes: [{
      field: 'messages',
      value: {
        contacts: [{ profile: { name: 'Test User' } }],
        messages: [{
          id: 'wamid.webhook-idempotency-1',
          from: '201000000000',
          type: 'text',
          text: { body: 'ابدأ' },
        }],
      },
    }],
  }],
};

function webhookRequest(payload = incomingMessage) {
  return new Request('https://example.test/webhooks/whatsapp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

function signedWebhookRequest(secret) {
  const rawBody = JSON.stringify(incomingMessage);
  const signature = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  return new Request('https://example.test/webhooks/whatsapp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': signature,
    },
    body: rawBody,
  });
}

function enableUnsignedTestMode(env) {
  env.ALLOW_UNSIGNED_WEBHOOKS = 'true';
  return env;
}

function payloadHash(payload) {
  const message = payload?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
  return createHash('sha256').update(JSON.stringify(message)).digest('hex');
}

async function readJson(response) {
  return { status: response.status, body: await response.json() };
}

function createWebhookHarness() {
  const harness = createD1Harness({ includeIssuedOrder: false, includeCustomer: false });
  harness.env.APP_ENV = 'development';
  return harness;
}

test('only one of two concurrent deliveries of a new event is processed', async () => {
  const { env, sqlite } = createWebhookHarness();
  enableUnsignedTestMode(env);

  const responses = await Promise.all([
    worker.fetch(webhookRequest(), env),
    worker.fetch(webhookRequest(), env),
  ]);
  const results = await Promise.all(responses.map(readJson));

  assert.deepEqual(results.map((result) => result.status), [200, 200]);
  assert.equal(results.filter((result) => result.body.recorded === true).length, 1);
  assert.equal(results.filter((result) => result.body.duplicate === true).length, 1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM message_events').get().count, 1);
  assert.equal(sqlite.prepare("SELECT status FROM message_events WHERE provider_event_id = 'message:wamid.webhook-idempotency-1'").get().status, 'PROCESSED');
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'WEBHOOK_RECEIVED'").get().count, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM customers WHERE provider_user_id = '201000000000'").get().count, 1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM conversation_sessions').get().count, 1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM outbound_messages WHERE source_event_id = ?').get('message:wamid.webhook-idempotency-1').count, 1);
  assert.match(sqlite.prepare('SELECT body FROM outbound_messages WHERE source_event_id = ?').get('message:wamid.webhook-idempotency-1').body, /لا توجد فئات متاحة/);
  sqlite.close();
});

test('same provider event id with a different payload is rejected without side effects', async () => {
  const { env, sqlite } = createWebhookHarness();
  enableUnsignedTestMode(env);

  const first = await worker.fetch(webhookRequest(), env);
  const changedPayload = structuredClone(incomingMessage);
  changedPayload.entry[0].changes[0].value.messages[0].text.body = 'رسالة مختلفة';
  const conflict = await worker.fetch(webhookRequest(changedPayload), env);
  const conflictBody = await conflict.json();

  assert.equal(first.status, 200);
  assert.equal(conflict.status, 409);
  assert.equal(conflictBody.error, 'event_id_payload_conflict');
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM message_events').get().count, 1);
  assert.equal(sqlite.prepare("SELECT payload_hash FROM message_events WHERE provider_event_id = 'message:wamid.webhook-idempotency-1'").get().payload_hash, payloadHash(incomingMessage));
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'WEBHOOK_RECEIVED'").get().count, 1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM conversation_sessions').get().count, 1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM outbound_messages WHERE source_event_id IS NOT NULL').get().count, 1);
  sqlite.close();
});

test('FAILED events are quarantined and never replayed automatically', async () => {
  const { env, sqlite } = createWebhookHarness();
  enableUnsignedTestMode(env);
  const hash = payloadHash(incomingMessage);

  sqlite.prepare(
    "INSERT INTO message_events(provider_event_id, payload_hash, event_type, payload_json, status, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, 'FAILED', ?, ?)",
  ).run('message:wamid.webhook-idempotency-1', hash, 'message.text', JSON.stringify(incomingMessage),
    '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z');
  sqlite.prepare(
    'INSERT INTO customers(id, provider_user_id, created_at, updated_at) VALUES (?, ?, ?, ?)',
  ).run('customer-1', '201000000000', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z');
  sqlite.prepare(
    'INSERT INTO conversation_sessions(customer_id, state, selected_category_id, payment_method_claim, expires_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('customer-1', 'PAYMENT_METHOD', 'daily', 'CASH', '2026-04-01T01:00:00.000Z', '2026-04-01T00:00:00.000Z');
  sqlite.prepare(
    "INSERT INTO audit_logs(actor_type, actor_id, action, entity_type, entity_id, details_json, created_at) VALUES (?, ?, 'WEBHOOK_RECEIVED', ?, ?, ?, ?)",
  ).run('WHATSAPP', '201000000000', 'MESSAGE_EVENT', 'message:wamid.webhook-idempotency-1', '{}', '2026-04-01T00:00:00.000Z');

  const response = await worker.fetch(webhookRequest(), env);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.duplicate, true);
  assert.equal(body.quarantined, true);
  assert.equal(body.status, 'FAILED');
  assert.equal(sqlite.prepare("SELECT status FROM message_events WHERE provider_event_id = 'message:wamid.webhook-idempotency-1'").get().status, 'FAILED');
  assert.equal(sqlite.prepare("SELECT state FROM conversation_sessions WHERE customer_id = 'customer-1'").get().state, 'PAYMENT_METHOD');
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'WEBHOOK_RECEIVED'").get().count, 1);
  sqlite.close();
});

test('legacy RECEIVED events are quarantined and never replayed automatically', async () => {
  const { env, sqlite } = createWebhookHarness();
  enableUnsignedTestMode(env);
  const hash = payloadHash(incomingMessage);

  sqlite.prepare(
    "INSERT INTO message_events(provider_event_id, payload_hash, event_type, payload_json, status, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, 'RECEIVED', ?, ?)",
  ).run('message:wamid.webhook-idempotency-1', hash, 'message.text', JSON.stringify(incomingMessage),
    '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z');

  const responses = await Promise.all([
    worker.fetch(webhookRequest(), env),
    worker.fetch(webhookRequest(), env),
  ]);
  const results = await Promise.all(responses.map(readJson));

  assert.deepEqual(results.map((result) => result.status), [202, 202]);
  assert.equal(results.every((result) => result.body.quarantined === true), true);
  assert.equal(results.every((result) => result.body.status === 'RECEIVED'), true);
  assert.equal(sqlite.prepare("SELECT status FROM message_events WHERE provider_event_id = 'message:wamid.webhook-idempotency-1'").get().status, 'RECEIVED');
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'WEBHOOK_RECEIVED'").get().count, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM conversation_sessions').get().count, 0);
  sqlite.close();
});

test('worker.fetch returns a processed duplicate without repeating conversation side effects', async () => {
  const { env, sqlite } = createWebhookHarness();
  enableUnsignedTestMode(env);

  const first = await worker.fetch(webhookRequest(), env);
  const duplicate = await worker.fetch(webhookRequest(), env);
  const firstBody = await first.json();
  const duplicateBody = await duplicate.json();

  assert.equal(first.status, 200);
  assert.equal(firstBody.recorded, true);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicateBody.duplicate, true);
  assert.equal(duplicateBody.inProgress, false);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM message_events').get().count, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'WEBHOOK_RECEIVED'").get().count, 1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM conversation_sessions').get().count, 1);
  sqlite.close();
});

test('worker.fetch rejects an invalid Meta signature before persisting the event', async () => {
  const { env, sqlite } = createWebhookHarness();
  env.WHATSAPP_APP_SECRET = 'test-app-secret';

  const response = await worker.fetch(new Request('https://example.test/webhooks/whatsapp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=invalid' },
    body: JSON.stringify(incomingMessage),
  }), env);

  assert.equal(response.status, 401);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM message_events').get().count, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM audit_logs').get().count, 0);
  sqlite.close();
});

test('worker.fetch accepts a valid Meta signature and processes the event', async () => {
  const { env, sqlite } = createWebhookHarness();
  env.WHATSAPP_APP_SECRET = 'test-app-secret';

  const response = await worker.fetch(signedWebhookRequest(env.WHATSAPP_APP_SECRET), env);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.recorded, true);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM message_events').get().count, 1);
  assert.equal(sqlite.prepare("SELECT status FROM message_events WHERE provider_event_id = 'message:wamid.webhook-idempotency-1'").get().status, 'PROCESSED');
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'WEBHOOK_RECEIVED'").get().count, 1);
  sqlite.close();
});


test('worker.fetch processes every message in a batched Meta webhook independently', async () => {
  const { env, sqlite } = createWebhookHarness();
  enableUnsignedTestMode(env);
  const payload = {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'entry-batch',
      changes: [{
        field: 'messages',
        value: {
          contacts: [
            { wa_id: '201000000001', profile: { name: 'First User' } },
            { wa_id: '201000000002', profile: { name: 'Second User' } },
          ],
          messages: [
            { id: 'wamid.batch-1', from: '201000000001', type: 'text', text: { body: 'ابدأ' } },
            { id: 'wamid.batch-2', from: '201000000002', type: 'text', text: { body: 'ابدأ' } },
          ],
        },
      }],
    }],
  };

  const response = await worker.fetch(webhookRequest(payload), env);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.batch, true);
  assert.equal(body.total, 2);
  assert.equal(body.processed, 2);
  assert.equal(body.duplicates, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM message_events').get().count, 2);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 2);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM conversation_sessions').get().count, 2);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'WEBHOOK_RECEIVED'").get().count, 2);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM outbound_messages WHERE source_event_id IS NOT NULL').get().count, 2);
  sqlite.close();
});

test('same message remains an idempotent duplicate when redelivered in a different batch composition', async () => {
  const { env, sqlite } = createWebhookHarness();
  enableUnsignedTestMode(env);
  const firstMessage = incomingMessage.entry[0].changes[0].value.messages[0];
  const firstPayload = {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'entry-single',
      changes: [{
        field: 'messages',
        value: {
          contacts: [{ wa_id: firstMessage.from, profile: { name: 'Test User' } }],
          messages: [firstMessage],
        },
      }],
    }],
  };
  const secondMessage = {
    id: 'wamid.batch-extra',
    from: '201000000099',
    type: 'text',
    text: { body: 'ابدأ' },
  };
  const expandedPayload = {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'entry-expanded',
      changes: [{
        field: 'messages',
        value: {
          contacts: [
            { wa_id: firstMessage.from, profile: { name: 'Test User' } },
            { wa_id: secondMessage.from, profile: { name: 'Other User' } },
          ],
          messages: [firstMessage, secondMessage],
        },
      }],
    }],
  };

  const first = await worker.fetch(webhookRequest(firstPayload), env);
  const expanded = await worker.fetch(webhookRequest(expandedPayload), env);
  const firstBody = await first.json();
  const expandedBody = await expanded.json();

  assert.equal(first.status, 200);
  assert.equal(firstBody.recorded, true);
  assert.equal(expanded.status, 200);
  assert.equal(expandedBody.batch, true);
  assert.equal(expandedBody.total, 2);
  assert.equal(expandedBody.processed, 1);
  assert.equal(expandedBody.duplicates, 1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM message_events').get().count, 2);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'WEBHOOK_RECEIVED'").get().count, 2);
  sqlite.close();
});


test('expired fenced PROCESSING event is reclaimed and queues exactly one conversation reply', async () => {
  const { env, sqlite } = createWebhookHarness();
  enableUnsignedTestMode(env);
  const hash = payloadHash(incomingMessage);
  sqlite.prepare(`
    INSERT INTO message_events(
      provider_event_id, payload_hash, event_type, payload_json, status,
      first_seen_at, last_seen_at, processing_token, processing_lease_expires_at,
      processing_attempts, conversation_required
    ) VALUES (?, ?, 'message.text', ?, 'PROCESSING', ?, ?, 'old-token',
      '2026-04-01T00:00:00.000Z', 1, 1)
  `).run(
    'message:wamid.webhook-idempotency-1', hash, JSON.stringify(incomingMessage),
    '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z',
  );
  const response = await worker.fetch(webhookRequest(), env);
  const body = await response.json();
  const event = sqlite.prepare(
    'SELECT status, processing_attempts, processing_token FROM message_events WHERE provider_event_id = ?',
  ).get('message:wamid.webhook-idempotency-1');
  assert.equal(response.status, 200);
  assert.equal(body.recorded, true);
  assert.equal(event.status, 'PROCESSED');
  assert.equal(event.processing_attempts, 2);
  assert.equal(event.processing_token, null);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM outbound_messages WHERE source_event_id = ?').get('message:wamid.webhook-idempotency-1').count, 1);
  sqlite.close();
});

test('legacy PROCESSING event without a fencing lease is not reclaimed blindly', async () => {
  const { env, sqlite } = createWebhookHarness();
  enableUnsignedTestMode(env);
  const hash = payloadHash(incomingMessage);
  sqlite.prepare(`
    INSERT INTO message_events(
      provider_event_id, payload_hash, event_type, payload_json, status, first_seen_at, last_seen_at
    ) VALUES (?, ?, 'message.text', ?, 'PROCESSING', ?, ?)
  `).run(
    'message:wamid.webhook-idempotency-1', hash, JSON.stringify(incomingMessage),
    '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z',
  );
  const response = await worker.fetch(webhookRequest(), env);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.duplicate, true);
  assert.equal(body.inProgress, true);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0);
  sqlite.close();
});


test('stale Webhook worker token cannot commit any conversation side effects', async () => {
  const { env, sqlite } = createWebhookHarness();
  sqlite.prepare(`
    INSERT INTO message_events(
      provider_event_id, payload_hash, event_type, payload_json, status,
      first_seen_at, last_seen_at, processing_token, processing_lease_expires_at,
      processing_attempts, conversation_required
    ) VALUES (?, ?, 'message.text', '{}', 'PROCESSING', ?, ?, 'current-token',
      '2026-12-26T20:00:00.000Z', 1, 1)
  `).run(
    'message:stale-worker', 'hash-stale-worker',
    '2026-12-26T18:00:00.000Z', '2026-12-26T18:00:00.000Z',
  );

  const result = await commitConversationEvent({
    providerEventId: 'message:stale-worker',
    providerUserId: '201000000077',
    waId: '201000000077',
    displayName: 'Stale Worker',
    eventType: 'message.text',
    messageText: 'ابدأ',
  }, env, '2026-12-26T18:01:00.000Z', 'stale-token');

  assert.deepEqual(result, { kind: 'lease_lost' });
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM conversation_sessions').get().count, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM outbound_messages').get().count, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM audit_logs').get().count, 0);
  sqlite.close();
});

test('admin webhook event inspection is authenticated, bounded, and redacts raw payload', async () => {
  const { env, sqlite } = createWebhookHarness();
  enableUnsignedTestMode(env);
  const received = await worker.fetch(webhookRequest(), env);
  assert.equal(received.status, 200);

  env.ADMIN_API_SECRET = 'test-admin-secret';
  const unauthorized = await worker.fetch(
    new Request('https://example.test/api/admin/webhooks/events'),
    env,
  );
  assert.equal(unauthorized.status, 401);

  const response = await worker.fetch(
    new Request('https://example.test/api/admin/webhooks/events?status=PROCESSED&limit=500', {
      headers: { authorization: 'Bearer test-admin-secret' },
    }),
    env,
  );
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.limit, 100);
  assert.equal(body.events.length, 1);
  assert.equal(body.events[0].status, 'PROCESSED');
  assert.equal(body.events[0].event_type, 'message.text');
  assert.equal(typeof body.events[0].payload_hash, 'string');
  assert.equal(Object.hasOwn(body.events[0], 'payload_json'), false);
  assert.equal(Object.hasOwn(body.events[0], 'messageText'), false);

  const invalidStatus = await worker.fetch(
    new Request('https://example.test/api/admin/webhooks/events?status=UNKNOWN', {
      headers: { authorization: 'Bearer test-admin-secret' },
    }),
    env,
  );
  assert.equal(invalidStatus.status, 400);
  sqlite.close();
});

test('unmatched delivery status is quarantined instead of marked processed', async () => {
  const { env, sqlite } = createWebhookHarness();
  enableUnsignedTestMode(env);
  const payload = {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'entry-status',
      changes: [{
        field: 'messages',
        value: {
          statuses: [{
            id: 'wamid.not-yet-known',
            status: 'delivered',
            timestamp: '1790000000',
            recipient_id: '201000000000',
          }],
        },
      }],
    }],
  };
  const request = () => webhookRequest(payload);

  const first = await worker.fetch(request(), env);
  const event = sqlite.prepare(
    'SELECT status, event_type FROM message_events WHERE provider_event_id = ?',
  ).get('status:wamid.not-yet-known:delivered');

  assert.equal(first.status, 500);
  assert.equal(event.status, 'FAILED');
  assert.equal(event.event_type, 'status.delivered');
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'WEBHOOK_RECEIVED'").get().count, 1);

  const replay = await worker.fetch(request(), env);
  const replayBody = await replay.json();
  assert.equal(replay.status, 200);
  assert.equal(replayBody.quarantined, true);
  assert.equal(replayBody.status, 'FAILED');
  assert.equal(sqlite.prepare(
    "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'WEBHOOK_RECEIVED'",
  ).get().count, 1);
  sqlite.close();
});


test('admin reconciles a quarantined delivery status only after its outbound target exists', async () => {
  const { env, sqlite } = createWebhookHarness();
  enableUnsignedTestMode(env);
  env.ADMIN_API_SECRET = 'test-admin-secret';
  const payload = {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'entry-reconcile',
      changes: [{
        field: 'messages',
        value: {
          statuses: [{
            id: 'wamid.reconcile-later',
            status: 'delivered',
            timestamp: '1790000000',
            recipient_id: '201000000000',
          }],
        },
      }],
    }],
  };

  const quarantined = await worker.fetch(webhookRequest(payload), env);
  assert.equal(quarantined.status, 500);
  assert.equal(sqlite.prepare(
    "SELECT status FROM message_events WHERE provider_event_id = ?",
  ).get('status:wamid.reconcile-later:delivered').status, 'FAILED');

  const beforeTarget = await worker.fetch(new Request(
    'https://example.test/api/admin/webhooks/delivery-status/reconcile',
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-admin-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ providerEventId: 'status:wamid.reconcile-later:delivered' }),
    },
  ), env);
  assert.equal(beforeTarget.status, 409);

  sqlite.prepare(`
    INSERT INTO outbound_messages(
      id, recipient_provider_user_id, kind, provider_message_id, status, created_at, updated_at
    ) VALUES (?, ?, 'CUSTOMER_TEXT', ?, 'SENT', ?, ?)
  `).run(
    'outbound-reconcile-1', '201000000000', 'wamid.reconcile-later',
    '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z',
  );

  const reconcileRequest = () => new Request(
    'https://example.test/api/admin/webhooks/delivery-status/reconcile',
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-admin-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ providerEventId: 'status:wamid.reconcile-later:delivered' }),
    },
  );
  const reconciled = await worker.fetch(reconcileRequest(), env);
  const body = await reconciled.json();
  assert.equal(reconciled.status, 200);
  assert.equal(body.reconciled, true);
  assert.equal(body.resent, false);
  assert.equal(sqlite.prepare(
    'SELECT status FROM outbound_messages WHERE id = ?',
  ).get('outbound-reconcile-1').status, 'DELIVERED');
  assert.equal(sqlite.prepare(
    'SELECT status FROM message_events WHERE provider_event_id = ?',
  ).get('status:wamid.reconcile-later:delivered').status, 'PROCESSED');
  assert.equal(sqlite.prepare(
    "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'WEBHOOK_DELIVERY_STATUS_RECONCILED'",
  ).get().count, 1);

  const repeated = await worker.fetch(reconcileRequest(), env);
  assert.equal(repeated.status, 409);
  assert.equal(sqlite.prepare(
    "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'WEBHOOK_DELIVERY_STATUS_RECONCILED'",
  ).get().count, 1);
  sqlite.close();
});


test('admin safely recovers a failed conversation event only when no later conversation side effects exist', async () => {
  const { env, sqlite } = createWebhookHarness();
  env.ADMIN_API_SECRET = 'test-admin-secret';
  const eventId = 'message:wamid.recovery-safe';
  const payload = structuredClone(incomingMessage);
  payload.entry[0].changes[0].value.messages[0].id = 'wamid.recovery-safe';
  const hash = payloadHash(payload);
  sqlite.prepare(`
    INSERT INTO message_events(
      provider_event_id, payload_hash, event_type, payload_json, status,
      first_seen_at, last_seen_at, processing_attempts, conversation_required, conversation_committed
    ) VALUES (?, ?, 'message.text', ?, 'FAILED', ?, ?, 1, 1, 0)
  `).run(eventId, hash, JSON.stringify(payload), '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z');

  const request = () => new Request(
    'https://example.test/api/admin/webhooks/events/recover-conversation',
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-admin-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ providerEventId: eventId }),
    },
  );
  const recovered = await worker.fetch(request(), env);
  const body = await recovered.json();
  assert.equal(recovered.status, 200);
  assert.equal(body.recovered, true);
  assert.equal(body.resent, false);
  assert.equal(body.cardIssued, false);
  assert.equal(sqlite.prepare(
    'SELECT status, conversation_committed, processing_token FROM message_events WHERE provider_event_id = ?',
  ).get(eventId).status, 'PROCESSED');
  assert.equal(sqlite.prepare(
    'SELECT conversation_committed FROM message_events WHERE provider_event_id = ?',
  ).get(eventId).conversation_committed, 1);
  assert.equal(sqlite.prepare(
    'SELECT COUNT(*) AS count FROM outbound_messages WHERE source_event_id = ?',
  ).get(eventId).count, 1);
  assert.equal(sqlite.prepare(
    "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'WEBHOOK_RECEIVED' AND entity_id = ?",
  ).get(eventId).count, 1);

  const repeated = await worker.fetch(request(), env);
  assert.equal(repeated.status, 409);
  assert.equal(sqlite.prepare(
    'SELECT COUNT(*) AS count FROM outbound_messages WHERE source_event_id = ?',
  ).get(eventId).count, 1);
  sqlite.close();
});

test('admin conversation recovery refuses an event older than the current session event', async () => {
  const { env, sqlite } = createWebhookHarness();
  env.ADMIN_API_SECRET = 'test-admin-secret';
  const eventId = 'message:wamid.recovery-stale';
  const payload = structuredClone(incomingMessage);
  payload.entry[0].changes[0].value.messages[0].id = 'wamid.recovery-stale';
  sqlite.prepare(`
    INSERT INTO message_events(
      provider_event_id, payload_hash, event_type, payload_json, status,
      first_seen_at, last_seen_at, processing_attempts, conversation_required, conversation_committed
    ) VALUES (?, ?, 'message.text', ?, 'FAILED', ?, ?, 1, 1, 0)
  `).run(eventId, payloadHash(payload), JSON.stringify(payload), '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z');
  sqlite.prepare(`
    INSERT INTO message_events(
      provider_event_id, payload_hash, event_type, payload_json, status, first_seen_at, last_seen_at
    ) VALUES ('message:later-event', 'later-hash', 'message.text', '{}', 'PROCESSED', ?, ?)
  `).run('2026-12-27T00:01:00.000Z', '2026-12-27T00:01:00.000Z');
  sqlite.prepare(`
    INSERT INTO customers(id, provider_user_id, created_at, updated_at)
    VALUES ('customer-later', '201000000000', ?, ?)
  `).run('2026-12-27T00:01:00.000Z', '2026-12-27T00:01:00.000Z');
  sqlite.prepare(`
    INSERT INTO conversation_sessions(
      customer_id, state, expires_at, updated_at, revision, last_event_id
    ) VALUES ('customer-later', 'SELECT_CATEGORY', ?, ?, 1, 'message:later-event')
  `).run('2026-12-27T01:00:00.000Z', '2026-12-27T00:01:00.000Z');

  const response = await worker.fetch(new Request(
    'https://example.test/api/admin/webhooks/events/recover-conversation',
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-admin-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ providerEventId: eventId }),
    },
  ), env);
  assert.equal(response.status, 409);
  assert.equal(sqlite.prepare(
    'SELECT status FROM message_events WHERE provider_event_id = ?',
  ).get(eventId).status, 'FAILED');
  assert.equal(sqlite.prepare(
    'SELECT COUNT(*) AS count FROM outbound_messages WHERE source_event_id = ?',
  ).get(eventId).count, 0);
  sqlite.close();
});


test('admin conversation recovery refuses when a later committed message exists even if the session pointer did not advance', async () => {
  const { env, sqlite } = createWebhookHarness();
  env.ADMIN_API_SECRET = 'test-admin-secret';
  const providerUserId = '201000000088';
  const eventId = 'message:wamid.recovery-between';
  const payload = structuredClone(incomingMessage);
  payload.entry[0].changes[0].value.messages[0].id = 'wamid.recovery-between';
  payload.entry[0].changes[0].value.messages[0].from = providerUserId;

  sqlite.prepare(`
    INSERT INTO message_events(
      provider_event_id, payload_hash, event_type, payload_json, status,
      first_seen_at, last_seen_at, conversation_required, conversation_committed,
      conversation_customer_id
    ) VALUES ('message:prior-event', 'prior-hash', 'message.text', '{}', 'PROCESSED',
      ?, ?, 1, 1, 'customer-ordered')
  `).run('2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z');
  sqlite.prepare(`
    INSERT INTO message_events(
      provider_event_id, payload_hash, event_type, payload_json, status,
      first_seen_at, last_seen_at, processing_attempts, conversation_required, conversation_committed
    ) VALUES (?, ?, 'message.text', ?, 'FAILED', ?, ?, 1, 1, 0)
  `).run(eventId, payloadHash(payload), JSON.stringify(payload), '2026-12-27T00:01:00.000Z', '2026-12-27T00:01:00.000Z');
  sqlite.prepare(`
    INSERT INTO message_events(
      provider_event_id, payload_hash, event_type, payload_json, status,
      first_seen_at, last_seen_at, conversation_required, conversation_committed,
      conversation_customer_id
    ) VALUES ('message:later-committed', 'later-hash', 'message.text', '{}', 'PROCESSED',
      ?, ?, 1, 1, 'customer-ordered')
  `).run('2026-12-27T00:02:00.000Z', '2026-12-27T00:02:00.000Z');
  sqlite.prepare(`
    INSERT INTO customers(id, provider_user_id, created_at, updated_at)
    VALUES ('customer-ordered', ?, ?, ?)
  `).run(providerUserId, '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z');
  sqlite.prepare(`
    INSERT INTO conversation_sessions(
      customer_id, state, expires_at, updated_at, revision, last_event_id
    ) VALUES ('customer-ordered', 'SELECT_CATEGORY', ?, ?, 1, 'message:prior-event')
  `).run('2026-12-27T01:00:00.000Z', '2026-12-27T00:00:00.000Z');

  const response = await worker.fetch(new Request(
    'https://example.test/api/admin/webhooks/events/recover-conversation',
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-admin-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ providerEventId: eventId }),
    },
  ), env);
  assert.equal(response.status, 409);
  assert.equal(sqlite.prepare(
    'SELECT status FROM message_events WHERE provider_event_id = ?',
  ).get(eventId).status, 'FAILED');
  assert.equal(sqlite.prepare(
    'SELECT COUNT(*) AS count FROM outbound_messages WHERE source_event_id = ?',
  ).get(eventId).count, 0);
  sqlite.close();
});



test('WhatsApp automatic issuance randomly selects one whole available card record atomically', async () => {
  const { env, sqlite } = createWebhookHarness();
  const eventId = 'message:wamid.auto-issue-random';
  const processingToken = 'token-auto-issue-random';
  const timestamp = '2026-12-27T09:00:00.000Z';
  const expected = new Map();

  sqlite.prepare(`INSERT INTO customers(id, provider_user_id, created_at, updated_at) VALUES ('customer-1', 'wa-user-1', ?, ?)`).run(timestamp, timestamp);
  sqlite.prepare(`INSERT INTO message_events(provider_event_id, payload_hash, event_type, payload_json, status, first_seen_at, last_seen_at, conversation_required, conversation_committed, conversation_customer_id) VALUES ('message:previous-category-selection', 'hash-previous-category-selection', 'message.text', '{}', 'PROCESSED', ?, ?, 1, 1, 'customer-1')`).run(timestamp, timestamp);
  sqlite.prepare(`INSERT INTO conversation_sessions(customer_id, state, selected_category_id, payment_method_claim, expires_at, updated_at, revision, last_event_id) VALUES ('customer-1', 'PAYMENT_METHOD', 'daily', NULL, '2026-12-27T10:00:00.000Z', ?, 4, 'message:previous-category-selection')`).run(timestamp);
  sqlite.prepare('INSERT INTO message_events(provider_event_id, payload_hash, event_type, payload_json, status, first_seen_at, last_seen_at, processing_token, processing_lease_expires_at, processing_attempts, conversation_required) VALUES (?, \'hash-auto-issue-random\', \'message.text\', \'{}\', \'PROCESSING\', ?, ?, ?, \'2026-12-27T09:02:00.000Z\', 1, 1)').run(eventId, timestamp, timestamp, processingToken);

  for (const [id, username, ciphertext, plan, createdAt] of [
    ['card-auto-oldest', 'user-auto-oldest', 'cipher-auto-oldest', 'plan-auto-oldest', '2026-01-01T00:00:00.000Z'],
    ['card-auto-middle', 'user-auto-middle', 'cipher-auto-middle', 'plan-auto-middle', '2026-01-02T00:00:00.000Z'],
    ['card-auto-newest', 'user-auto-newest', 'cipher-auto-newest', 'plan-auto-newest', '2026-01-03T00:00:00.000Z'],
  ]) {
    expected.set(id, { id, username, password_ciphertext: ciphertext, plan });
    sqlite.prepare('INSERT INTO cards(id, category_id, username, password_ciphertext, plan, status, created_at, updated_at) VALUES (?, \'daily\', ?, ?, ?, \'AVAILABLE\', ?, ?)').run(id, username, ciphertext, plan, createdAt, createdAt);
  }

  const preparedSql = [];
  const originalPrepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql) => {
    preparedSql.push(sql);
    return originalPrepare(sql);
  };

  const result = await commitConversationEvent({
    providerEventId: eventId,
    providerUserId: 'wa-user-1',
    waId: 'wa-user-1',
    displayName: 'Auto Issue Test',
    eventType: 'message.text',
    messageText: 'كاش',
  }, env, timestamp, processingToken);

  assert.equal(result.kind, 'committed');
  assert.equal(result.conversation.issuance, 'issued');
  assert.equal(result.conversation.state, 'COMPLETED');
  assert.equal(preparedSql.some((sql) => /ORDER BY RANDOM\(\)/i.test(sql)), true);
  assert.equal(
    preparedSql.some((sql) => /ORDER BY cards\.created_at ASC, cards\.id ASC/i.test(sql)),
    false,
  );

  const order = sqlite.prepare('SELECT id, card_id, status, payment_method_claim FROM orders WHERE idempotency_key = ?').get('wa-event:' + eventId);
  assert.ok(order);
  assert.equal(order.status, 'ISSUED');
  assert.equal(order.payment_method_claim, 'CASH');

  const selectedRecord = sqlite.prepare('SELECT id, username, password_ciphertext, plan, status, order_id FROM cards WHERE id = ?').get(order.card_id);
  assert.deepEqual({
    id: selectedRecord.id,
    username: selectedRecord.username,
    password_ciphertext: selectedRecord.password_ciphertext,
    plan: selectedRecord.plan,
  }, expected.get(order.card_id));
  assert.equal(selectedRecord.status, 'ISSUED');
  assert.equal(selectedRecord.order_id, order.id);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM cards WHERE status = 'ISSUED'").get().count, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM cards WHERE status = 'AVAILABLE'").get().count, 2);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM orders').get().count, 1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM outbound_messages WHERE order_id = ?').get(order.id).count, 2);
  assert.equal(sqlite.prepare('SELECT status FROM message_events WHERE provider_event_id = ?').get(eventId).status, 'PROCESSED');
  const finalSession = sqlite.prepare('SELECT state, revision, last_event_id FROM conversation_sessions WHERE customer_id = ?').get('customer-1');
  assert.equal(finalSession.state, 'COMPLETED');
  assert.equal(finalSession.revision, 5);
  assert.equal(finalSession.last_event_id, eventId);

  sqlite.close();
});


test('stale SENT webhook cannot downgrade a FAILED outbound message', async () => {
  const { env, sqlite } = createWebhookHarness();
  enableUnsignedTestMode(env);
  const providerMessageId = 'wamid.failed-then-stale-sent';
  const timestamp = '2026-12-27T09:30:00.000Z';

  sqlite.prepare(`
    INSERT INTO outbound_messages(
      id, recipient_provider_user_id, kind, provider_message_id, status, created_at, updated_at
    ) VALUES (?, ?, 'CUSTOMER_TEXT', ?, 'FAILED', ?, ?)
  `).run('outbound-failed-stale-sent', '201000000000', providerMessageId, timestamp, timestamp);

  const payload = {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'entry-stale-sent',
      changes: [{
        field: 'messages',
        value: {
          statuses: [{
            id: providerMessageId,
            status: 'sent',
            timestamp: '1790000000',
            recipient_id: '201000000000',
          }],
        },
      }],
    }],
  };

  const response = await worker.fetch(webhookRequest(payload), env);
  assert.equal(response.status, 200);
  assert.equal(
    sqlite.prepare('SELECT status FROM outbound_messages WHERE id = ?')
      .get('outbound-failed-stale-sent').status,
    'FAILED',
  );
  assert.equal(
    sqlite.prepare('SELECT status FROM message_events WHERE provider_event_id = ?')
      .get(`status:${providerMessageId}:sent`).status,
    'PROCESSED',
  );
  sqlite.close();
});

test('admin reconciliation of a stale SENT event preserves FAILED outbound status', async () => {
  const { env, sqlite } = createWebhookHarness();
  env.ADMIN_API_SECRET = 'test-admin-secret';
  const providerMessageId = 'wamid.failed-admin-stale-sent';
  const providerEventId = `status:${providerMessageId}:sent`;
  const timestamp = '2026-12-27T09:40:00.000Z';

  const payload = {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'entry-admin-stale-sent',
      changes: [{
        field: 'messages',
        value: {
          statuses: [{
            id: providerMessageId,
            status: 'sent',
            timestamp: '1790000000',
            recipient_id: '201000000000',
          }],
        },
      }],
    }],
  };

  sqlite.prepare(`
    INSERT INTO outbound_messages(
      id, recipient_provider_user_id, kind, provider_message_id, status, created_at, updated_at
    ) VALUES (?, ?, 'CUSTOMER_TEXT', ?, 'FAILED', ?, ?)
  `).run('outbound-admin-failed-stale-sent', '201000000000', providerMessageId, timestamp, timestamp);

  sqlite.prepare(`
    INSERT INTO message_events(
      provider_event_id, payload_hash, event_type, payload_json, status, first_seen_at, last_seen_at
    ) VALUES (?, ?, 'status.sent', ?, 'FAILED', ?, ?)
  `).run(providerEventId, 'stale-sent-payload-hash', JSON.stringify(payload), timestamp, timestamp);

  const response = await worker.fetch(new Request(
    'https://example.test/api/admin/webhooks/delivery-status/reconcile',
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-admin-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ providerEventId }),
    },
  ), env);

  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.reconciled, true);
  assert.equal(body.resent, false);
  assert.equal(
    sqlite.prepare('SELECT status FROM outbound_messages WHERE id = ?')
      .get('outbound-admin-failed-stale-sent').status,
    'FAILED',
  );
  assert.equal(
    sqlite.prepare('SELECT status FROM message_events WHERE provider_event_id = ?')
      .get(providerEventId).status,
    'PROCESSED',
  );
  sqlite.close();
});
