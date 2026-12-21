import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { createD1Harness } from './helpers/d1_sqlite_harness.js';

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

function webhookRequest() {
  return new Request('https://example.test/webhooks/whatsapp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(incomingMessage),
  });
}

function enableUnsignedTestMode(env) {
  env.ALLOW_UNSIGNED_WEBHOOKS = 'true';
  return env;
}

async function readJson(response) {
  return { status: response.status, body: await response.json() };
}

test('worker.fetch processes only one of two concurrent deliveries of a new event', async () => {
  const { env, sqlite } = createD1Harness();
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
  sqlite.close();
});

test('worker.fetch compare-and-set permits only one concurrent retry of a FAILED event', async () => {
  const { env, sqlite } = createD1Harness();
  enableUnsignedTestMode(env);

  sqlite.prepare(`
    INSERT INTO message_events(
      provider_event_id, payload_hash, event_type, payload_json, status, first_seen_at, last_seen_at
    ) VALUES (
      'message:wamid.webhook-idempotency-1', 'previous-hash', 'message.text', '{}', 'FAILED',
      '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'
    )
  `).run();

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
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM conversation_sessions').get().count, 1);
  sqlite.close();
});

test('worker.fetch returns a processed duplicate without repeating conversation side effects', async () => {
  const { env, sqlite } = createD1Harness();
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
