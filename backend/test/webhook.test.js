import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { normalizeWebhookEvent } from '../src/whatsapp.js';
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
  const response = await worker.fetch(new Request('https://example.test/health'), { APP_ENV: 'development' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    service: 'netcards-backend',
    phase: 'phase-6-operations-dashboard',
  });
});

test('admin endpoints require a bearer secret and unknown routes return 404', async () => {
  const env = { APP_ENV: 'development', ADMIN_API_SECRET: 'admin-secret' };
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

  const dashboard = await worker.fetch(new Request('https://example.test/admin/operations'), env);
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /NetCards Operations Dashboard/);

  const notFoundResponse = await worker.fetch(
    new Request('https://example.test/not-found'),
    env,
  );
  assert.equal(notFoundResponse.status, 404);
});

test('WhatsApp verification endpoint returns the challenge for a valid token', async () => {
  const url = new URL('https://example.test/webhooks/whatsapp');
  url.searchParams.set('hub.mode', 'subscribe');
  url.searchParams.set('hub.verify_token', 'verify-secret');
  url.searchParams.set('hub.challenge', 'challenge-123');
  const response = await worker.fetch(new Request(url), {
    APP_ENV: 'development',
    WHATSAPP_VERIFY_TOKEN: 'verify-secret',
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'challenge-123');
});
