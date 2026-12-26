import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { normalizeWebhookEvent, normalizeWebhookEvents } from '../src/whatsapp.js';
import { timingSafeEqual, verifyMetaSignature } from '../src/security.js';

const incomingMessage = {
  object: 'whatsapp_business_account',
  entry: [{ id: 'entry-1', changes: [{ field: 'messages', value: {
    contacts: [{ profile: { name: 'Test User' } }],
    messages: [{ id: 'wamid.test-1', from: '201000000000', type: 'text', text: { body: 'ابدأ' } }],
  } }] }],
};

test('normalizes an incoming message with stable provider event id', async () => {
  const event = await normalizeWebhookEvent(incomingMessage);
  assert.equal(event.providerEventId, 'message:wamid.test-1');
  assert.equal(event.eventType, 'message.text');
  assert.equal(event.providerUserId, '201000000000');
  assert.equal(event.messageText, 'ابدأ');
});

test('same webhook payload receives the same event id', async () => {
  const first = await normalizeWebhookEvent(incomingMessage);
  const second = await normalizeWebhookEvent(incomingMessage);
  assert.equal(first.providerEventId, second.providerEventId);
  assert.equal(first.payloadHash, second.payloadHash);
});

test('normalizes batched webhooks across multiple entries, messages, and statuses', async () => {
  const batched = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'entry-1',
        changes: [{
          field: 'messages',
          value: {
            contacts: [
              { wa_id: '201000000001', profile: { name: 'Ali' } },
              { wa_id: '201000000002', profile: { name: 'Sara' } },
            ],
            messages: [
              { id: 'wamid.m1', from: '201000000001', type: 'text', text: { body: 'ابدأ' } },
              { id: 'wamid.m2', from: '201000000002', type: 'text', text: { body: '1' } },
            ],
            statuses: [
              { id: 'wamid.s1', status: 'delivered', timestamp: '1797804000', recipient_id: '201000000001' },
            ],
          },
        }],
      },
      {
        id: 'entry-2',
        changes: [{
          field: 'messages',
          value: {
            statuses: [
              { id: 'wamid.s2', status: 'read', timestamp: '1797804010', recipient_id: '201000000002' },
            ],
          },
        }],
      },
    ],
  };
  const events = await normalizeWebhookEvents(batched);
  assert.equal(events.length, 4);
  assert.deepEqual(
    events.map((event) => event.providerEventId),
    ['message:wamid.m1', 'message:wamid.m2', 'status:wamid.s1:delivered', 'status:wamid.s2:read'],
  );
  assert.equal(events[0].displayName, 'Ali');
  assert.equal(events[1].displayName, 'Sara');
  assert.equal(events[2].deliveryStatus.status, 'DELIVERED');
  assert.equal(events[3].deliveryStatus.status, 'READ');
});

test('constant-time comparison rejects different values', () => {
  assert.equal(timingSafeEqual('abc', 'abc'), true);
  assert.equal(timingSafeEqual('abc', 'abd'), false);
  assert.equal(timingSafeEqual('abc', 'abcd'), false);
});

test('Meta signature validation accepts a valid signature and rejects a bad one', async () => {
  const raw = JSON.stringify(incomingMessage);
  const validHeader = 'sha256=' + (await import('node:crypto')).createHmac('sha256', 'test-secret').update(raw).digest('hex');
  assert.equal(await verifyMetaSignature(raw, validHeader, 'test-secret'), true);
  assert.equal(await verifyMetaSignature(raw, 'sha256=bad', 'test-secret'), false);
});

test('health endpoint is public and reports phase six operations dashboard mode', async () => {
  const response = await worker.fetch(new Request('https://example.test/health'), {});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    service: 'netcards-backend',
    phase: 'phase-6-operations-dashboard',
  });
});

test('admin endpoints require a bearer secret and unknown routes return 404', async () => {
  const env = { ADMIN_API_SECRET: 'admin-secret' };
  const unauthorizedResponse = await worker.fetch(
    new Request('https://example.test/api/admin/inventory'),
    env,
  );
  assert.equal(unauthorizedResponse.status, 401);

  const unauthorizedReservation = await worker.fetch(
    new Request('https://example.test/api/admin/orders/reserve', {
      method: 'POST',
      body: JSON.stringify({}),
      headers: { 'content-type': 'application/json' },
    }),
    env,
  );
  assert.equal(unauthorizedReservation.status, 401);

  const unauthorizedConfirmation = await worker.fetch(
    new Request('https://example.test/api/admin/orders/confirm', {
      method: 'POST',
      body: JSON.stringify({ orderId: 'order-1' }),
      headers: { 'content-type': 'application/json' },
    }),
    env,
  );
  assert.equal(unauthorizedConfirmation.status, 401);

  const unauthorizedClaim = await worker.fetch(
    new Request('https://example.test/api/admin/outbound/claim', {
      method: 'POST',
      body: JSON.stringify({ outboundMessageId: 'message-1' }),
      headers: { 'content-type': 'application/json' },
    }),
    env,
  );
  assert.equal(unauthorizedClaim.status, 401);

  const unauthorizedResult = await worker.fetch(
    new Request('https://example.test/api/admin/outbound/result', {
      method: 'POST',
      body: JSON.stringify({ outboundMessageId: 'message-1' }),
      headers: { 'content-type': 'application/json' },
    }),
    env,
  );
  assert.equal(unauthorizedResult.status, 401);

  for (const path of [
    '/api/admin/operations/summary',
    '/api/admin/operations/messages',
    '/api/admin/operations/attempts',
  ]) {
    const response = await worker.fetch(new Request(`https://example.test${path}`), env);
    assert.equal(response.status, 401, path);
  }

  const unauthorizedRetry = await worker.fetch(
    new Request('https://example.test/api/admin/operations/messages/retry', {
      method: 'POST',
      body: JSON.stringify({ outboundMessageId: 'message-1' }),
      headers: { 'content-type': 'application/json' },
    }),
    env,
  );
  assert.equal(unauthorizedRetry.status, 401);

  const dashboard = await worker.fetch(new Request('https://example.test/admin/operations'), env);
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /NetCards Operations Dashboard/);

  const notFoundResponse = await worker.fetch(
    new Request('https://example.test/not-found'),
    env,
  );
  assert.equal(notFoundResponse.status, 404);
});

test('webhook fails closed in staging and production when unsigned webhooks are enabled or secrets are missing', async () => {
  const unsignedStaging = await worker.fetch(
    new Request('https://example.test/webhooks/whatsapp', {
      method: 'POST',
      body: JSON.stringify(incomingMessage),
      headers: { 'content-type': 'application/json' },
    }),
    {
      APP_ENV: 'staging',
      ALLOW_UNSIGNED_WEBHOOKS: 'true',
      ADMIN_API_SECRET: 'admin',
      WHATSAPP_APP_SECRET: 'app',
      WHATSAPP_VERIFY_TOKEN: 'verify',
    },
  );
  assert.equal(unsignedStaging.status, 500);
  assert.deepEqual(await unsignedStaging.json(), { error: 'configuration_error' });

  const incompleteProd = await worker.fetch(
    new Request('https://example.test/api/admin/inventory', {
      headers: { authorization: 'Bearer admin' },
    }),
    { APP_ENV: 'production', ADMIN_API_SECRET: 'admin' },
  );
  assert.equal(incompleteProd.status, 500);
  assert.deepEqual(await incompleteProd.json(), { error: 'configuration_error' });
});

test('WhatsApp verification endpoint returns the challenge for a valid token', async () => {
  const url = new URL('https://example.test/webhooks/whatsapp');
  url.searchParams.set('hub.mode', 'subscribe');
  url.searchParams.set('hub.verify_token', 'verify-secret');
  url.searchParams.set('hub.challenge', 'challenge-123');
  const response = await worker.fetch(new Request(url), {
    WHATSAPP_VERIFY_TOKEN: 'verify-secret',
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'challenge-123');
});

test('webhook POST processes all events in a multi-event batch and deduplicates retries', async () => {
  const seen = new Map();
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              if (sql.includes('INSERT OR IGNORE INTO message_events')) {
                const eventId = args[0];
                if (seen.has(eventId)) return { meta: { changes: 0 } };
                seen.set(eventId, 'RECEIVED');
                return { meta: { changes: 1 } };
              }
              if (sql.includes("UPDATE message_events SET status = 'PROCESSED'")) {
                seen.set(args[1], 'PROCESSED');
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            },
            async first() {
              if (sql.includes('SELECT status FROM message_events')) {
                return { status: seen.get(args[0]) ?? null };
              }
              return null;
            },
          };
        },
      };
    },
  };

  const payload = {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'entry-1',
      changes: [{
        field: 'messages',
        value: {
          statuses: [
            { id: 'wamid.batch-1', status: 'sent', timestamp: '1797804000' },
            { id: 'wamid.batch-2', status: 'delivered', timestamp: '1797804005' },
          ],
        },
      }],
    }],
  };
  const env = { ALLOW_UNSIGNED_WEBHOOKS: 'true', DB: db };
  const first = await worker.fetch(new Request('https://example.test/webhooks/whatsapp', {
    method: 'POST',
    body: JSON.stringify(payload),
    headers: { 'content-type': 'application/json' },
  }), env);
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.equal(firstBody.batch, true);
  assert.equal(firstBody.total, 2);
  assert.equal(firstBody.processed, 2);
  assert.equal(firstBody.duplicates, 0);

  const retry = await worker.fetch(new Request('https://example.test/webhooks/whatsapp', {
    method: 'POST',
    body: JSON.stringify(payload),
    headers: { 'content-type': 'application/json' },
  }), env);
  assert.equal(retry.status, 200);
  const retryBody = await retry.json();
  assert.equal(retryBody.processed, 0);
  assert.equal(retryBody.duplicates, 2);
});
