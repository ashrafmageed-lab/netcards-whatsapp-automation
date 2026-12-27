import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCardDeliveryText, composeCardDeliveryContent } from '../src/card_delivery.js';
import { dispatchOutboundMessage } from '../src/outbound_dispatcher.js';

const message = {
  id: 'message-card-1',
  kind: 'CUSTOMER_TEXT',
  recipient_provider_user_id: '201000000000',
  lease_token: 'lease-card-1',
};

function fakeEnv(card, leaseToken = message.lease_token) {
  return {
    DB: {
      prepare() {
        return {
          bind() {
            return {
              first: async () => ({
                ...card,
                lease_token: card.lease_token ?? leaseToken,
              }),
            };
          },
        };
      },
    },
  };
}

test('builds bounded Arabic card delivery text in memory', () => {
  const body = buildCardDeliveryText({ username: 'user-1', password: 'pass-1', plan: 'daily' });
  assert.match(body, /اسم المستخدم: user-1/);
  assert.match(body, /كلمة المرور: pass-1/);
  assert.match(body, /الباقة: daily/);
});

test('composes card content only for an issued order and issued card', async () => {
  const ciphertext = 'encrypted-value-never-returned';
  const content = await composeCardDeliveryContent({
    message,
    env: fakeEnv({
      outbound_message_id: message.id,
      kind: 'CUSTOMER_TEXT',
      message_status: 'PENDING',
      card_id: 'card-1',
      order_status: 'ISSUED',
      card_status: 'ISSUED',
      username: 'user-1',
      password_ciphertext: ciphertext,
      plan: 'daily',
    }),
    decryptCardPassword: async (value, _env, options) => {
      assert.equal(value, ciphertext);
      assert.equal(options.cardId, 'card-1');
      return 'plain-password-only-in-memory';
    },
  });

  assert.match(content.body, /plain-password-only-in-memory/);
  assert.equal(JSON.stringify(content).includes(ciphertext), false);
});

test('rejects delivery for non-issued or non-pending records', async () => {
  await assert.rejects(
    composeCardDeliveryContent({
      message,
      env: fakeEnv({
        outbound_message_id: message.id,
        message_status: 'PENDING',
        order_status: 'ISSUED',
        card_status: 'DELIVERED',
        username: 'user-1',
        password_ciphertext: 'ciphertext',
      }),
      decryptCardPassword: async () => 'password',
    }),
    /card_delivery_state_not_ready/,
  );
});

test('hides decryption failures behind a stable error', async () => {
  await assert.rejects(
    composeCardDeliveryContent({
      message,
      env: fakeEnv({
        outbound_message_id: message.id,
        message_status: 'PENDING',
        card_id: 'card-1',
        order_status: 'ISSUED',
        card_status: 'ISSUED',
        username: 'user-1',
        password_ciphertext: 'ciphertext',
      }),
      decryptCardPassword: async () => { throw new Error('secret provider detail'); },
    }),
    (error) => error.message === 'card_password_decryption_failed'
      && !error.message.includes('secret provider detail'),
  );
});

test('runs the Composer only after claiming and never passes ciphertext to the provider', async () => {
  const events = [];
  const result = await dispatchOutboundMessage({
    input: { outboundMessageId: message.id },
    env: { WHATSAPP_SEND_ENABLED: 'true' },
    client: {
      sendText: async (input) => {
        events.push(input);
        return { providerMessageId: 'wamid.card-1' };
      },
      sendImage: async () => {},
    },
    claim: async () => {
      events.push('claimed');
      return { kind: 'claimed', message };
    },
    composeContent: async ({ message: claimedMessage }) => {
      assert.equal(claimedMessage.lease_token, message.lease_token);
      events.push('composed');
      return { body: 'بيانات مؤقتة في الذاكرة' };
    },
    recordResult: async (input) => {
      events.push(input);
      return { kind: 'recorded', status: 'SENT' };
    },
  });

  assert.equal(result.kind, 'sent');
  assert.deepEqual(events, [
    'claimed',
    'composed',
    { kind: 'text', recipient: '201000000000', body: 'بيانات مؤقتة في الذاكرة', previewUrl: false },
    {
      outboundMessageId: message.id,
      leaseToken: message.lease_token,
      status: 'SENT',
      providerMessageId: 'wamid.card-1',
    },
  ]);
});


test('does not report SENT when the provider accepted but the lease-bound result was not recorded', async () => {
  let providerCalls = 0;
  let recordCalls = 0;
  const result = await dispatchOutboundMessage({
    input: { outboundMessageId: message.id },
    env: { WHATSAPP_SEND_ENABLED: 'true' },
    content: { body: 'بيانات الكارت' },
    client: {
      sendText: async () => {
        providerCalls++;
        return { providerMessageId: 'wamid-accepted' };
      },
      sendImage: async () => {},
    },
    claim: async () => ({ kind: 'claimed', message }),
    recordResult: async () => {
      recordCalls++;
      return { kind: 'lease_lost' };
    },
  });

  assert.equal(result.kind, 'unknown');
  assert.equal(result.reason, 'provider_accepted_result_not_persisted');
  assert.deepEqual(result.recorded, { kind: 'lease_lost' });
  assert.equal(providerCalls, 1);
  assert.equal(recordCalls, 1);
});


test('requires a stable card ID before invoking the decryptor', async () => {
  let decryptCalled = false;
  await assert.rejects(
    composeCardDeliveryContent({
      message,
      env: fakeEnv({
        outbound_message_id: message.id,
        kind: 'CUSTOMER_TEXT',
        message_status: 'PENDING',
        order_status: 'ISSUED',
        card_status: 'ISSUED',
        username: 'user-1',
        password_ciphertext: 'ciphertext',
      }),
      decryptCardPassword: async () => { decryptCalled = true; return 'password'; },
    }),
    /card_id_required/,
  );
  assert.equal(decryptCalled, false);
});


test('ADMIN_NOTIFICATION composer also binds password decryption to the card ID', async () => {
  const { composeAdminNotificationContent } = await import('../src/card_delivery.js');
  const adminMessage = {
    id: 'message-admin-1',
    kind: 'ADMIN_NOTIFICATION',
    recipient_provider_user_id: '201111111111',
    lease_token: 'lease-admin-1',
  };
  const content = await composeAdminNotificationContent({
    message: adminMessage,
    env: fakeEnv({
      outbound_message_id: adminMessage.id,
      message_status: 'PENDING',
      lease_token: adminMessage.lease_token,
      order_id: 'order-1',
      payment_method_claim: 'CASH',
      order_status: 'ISSUED',
      card_id: 'card-admin-1',
      card_status: 'ISSUED',
      username: 'user-admin',
      password_ciphertext: 'ciphertext-admin',
      plan: 'daily',
      issued_at: '2026-12-26T12:00:00.000Z',
      category_name: 'يومي',
      customer_wa_id: '201000000000',
      customer_delivery_status: 'PENDING',
    }, adminMessage.lease_token),
    decryptCardPassword: async (_ciphertext, _env, options) => {
      assert.equal(options.cardId, 'card-admin-1');
      return 'admin-password-in-memory';
    },
  });
  assert.match(content.body, /admin-password-in-memory/);
  assert.equal(content.body.includes('ciphertext-admin'), false);
});
