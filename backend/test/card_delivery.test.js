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

function fakeEnv(card, onQuery) {
  return {
    DB: {
      prepare(sql) {
        return {
          bind(...bindings) {
            if (onQuery) onQuery(sql, bindings);
            return { first: async () => card };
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

test('composes card content only for an issued order and issued card with matching lease', async () => {
  const ciphertext = 'encrypted-value-never-returned';
  let capturedSql = '';
  let capturedBindings = [];
  const content = await composeCardDeliveryContent({
    message,
    env: fakeEnv({
      outbound_message_id: message.id,
      kind: 'CUSTOMER_TEXT',
      message_status: 'PENDING',
      lease_token: message.lease_token,
      order_status: 'ISSUED',
      card_status: 'ISSUED',
      username: 'user-1',
      password_ciphertext: ciphertext,
      plan: 'daily',
    }, (sql, bindings) => {
      capturedSql = sql;
      capturedBindings = bindings;
    }),
    decryptCardPassword: async (value) => {
      assert.equal(value, ciphertext);
      return 'plain-password-only-in-memory';
    },
  });

  assert.match(capturedSql, /m\.lease_token\s*=\s*\?/);
  assert.deepEqual(capturedBindings, [message.id, message.lease_token]);
  assert.match(content.body, /plain-password-only-in-memory/);
  assert.equal(JSON.stringify(content).includes(ciphertext), false);
});

test('rejects delivery when lease_token is missing or does not match', async () => {
  await assert.rejects(
    composeCardDeliveryContent({
      message: { ...message, lease_token: '' },
      env: fakeEnv(null),
      decryptCardPassword: async () => 'password',
    }),
    /lease_token_required/,
  );

  await assert.rejects(
    composeCardDeliveryContent({
      message,
      env: fakeEnv({
        outbound_message_id: message.id,
        message_status: 'PENDING',
        lease_token: 'different-lease',
        order_status: 'ISSUED',
        card_status: 'ISSUED',
        username: 'user-1',
        password_ciphertext: 'ciphertext',
      }),
      decryptCardPassword: async () => 'password',
    }),
    /card_delivery_lease_mismatch/,
  );
});

test('rejects delivery for non-issued or non-pending records', async () => {
  await assert.rejects(
    composeCardDeliveryContent({
      message,
      env: fakeEnv({
        outbound_message_id: message.id,
        message_status: 'PENDING',
        lease_token: message.lease_token,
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
        lease_token: message.lease_token,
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

test('composes ADMIN_NOTIFICATION in memory with matching lease and without exposing ciphertext', async () => {
  const { buildAdminNotificationText, composeAdminNotificationContent } = await import('../src/card_delivery.js');
  const text = buildAdminNotificationText({
    orderId: 'order-admin-1',
    customerWaId: '201000000000',
    categoryName: 'يومي',
    username: 'u-admin',
    password: 'p-admin-in-memory',
    plan: '1GB',
    paymentMethodClaim: 'CASH',
    issuedAt: '2026-12-26T12:00:00.000Z',
    customerDeliveryStatus: 'SENT',
  });
  assert.match(text, /رقم العملية: order-admin-1/);
  assert.match(text, /حالة إرسال العميل: SENT/);

  const adminMessage = {
    id: 'msg-admin-1',
    kind: 'ADMIN_NOTIFICATION',
    recipient_provider_user_id: '201111111111',
    lease_token: 'lease-admin-1',
  };
  let sqlSeen = '';
  const ciphertext = 'admin-cipher-secret';
  const composed = await composeAdminNotificationContent({
    message: adminMessage,
    env: fakeEnv({
      outbound_message_id: adminMessage.id,
      kind: 'ADMIN_NOTIFICATION',
      message_status: 'PENDING',
      lease_token: adminMessage.lease_token,
      order_id: 'order-admin-1',
      payment_method_claim: 'VODAFONE_CASH',
      order_status: 'ISSUED',
      card_status: 'ISSUED',
      username: 'u-admin',
      password_ciphertext: ciphertext,
      plan: '1GB',
      issued_at: '2026-12-26T12:00:00.000Z',
      category_name: 'يومي',
      customer_wa_id: '201000000000',
      customer_delivery_status: 'DELIVERED',
    }, (sql) => { sqlSeen = sql; }),
    decryptCardPassword: async () => 'p-admin-in-memory',
  });

  assert.match(sqlSeen, /m\.lease_token\s*=\s*\?/);
  assert.match(composed.body, /p-admin-in-memory/);
  assert.match(composed.body, /DELIVERED/);
  assert.equal(JSON.stringify(composed).includes(ciphertext), false);
});
