import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildProviderInput,
  dispatchOutboundMessage,
} from '../src/outbound_dispatcher.js';

test('builds provider input without storing card credentials', () => {
  assert.deepEqual(buildProviderInput({
    kind: 'CUSTOMER_TEXT',
    recipient_provider_user_id: '201000000000',
  }, { body: 'بيانات التسليم' }), {
    kind: 'text',
    recipient: '201000000000',
    body: 'بيانات التسليم',
    previewUrl: false,
  });

  assert.deepEqual(buildProviderInput({
    kind: 'CUSTOMER_IMAGE',
    recipient_provider_user_id: '201000000000',
  }, { id: 'media-123', caption: 'الكارت' }), {
    kind: 'image',
    recipient: '201000000000',
    id: 'media-123',
    link: undefined,
    caption: 'الكارت',
  });
});

test('does not claim or send while the explicit send flag is disabled', async () => {
  let claimed = false;
  const result = await dispatchOutboundMessage({
    input: { outboundMessageId: 'message-1' },
    env: { WHATSAPP_SEND_ENABLED: 'false' },
    client: { sendText: async () => { throw new Error('must not send'); }, sendImage: async () => {} },
    claim: async () => { claimed = true; return { kind: 'claimed' }; },
  });
  assert.deepEqual(result, { kind: 'disabled', reason: 'whatsapp_send_disabled' });
  assert.equal(claimed, false);
});

test('claims, sends text, and records SENT using the same lease', async () => {
  const calls = [];
  const result = await dispatchOutboundMessage({
    input: { outboundMessageId: 'message-1' },
    env: { WHATSAPP_SEND_ENABLED: 'true' },
    content: { body: 'بيانات آمنة' },
    client: { sendText: async (input) => { calls.push(input); return { providerMessageId: 'wamid.sent' }; }, sendImage: async () => {} },
    claim: async () => ({ kind: 'claimed', message: {
      id: 'message-1',
      kind: 'CUSTOMER_TEXT',
      recipient_provider_user_id: '201000000000',
      lease_token: 'lease-1',
    } }),
    recordResult: async (input) => { calls.push(input); return { kind: 'recorded', status: 'SENT' }; },
  });

  assert.equal(result.kind, 'sent');
  assert.equal(result.providerMessageId, 'wamid.sent');
  assert.deepEqual(calls, [
    { kind: 'text', recipient: '201000000000', body: 'بيانات آمنة', previewUrl: false },
    {
      outboundMessageId: 'message-1',
      leaseToken: 'lease-1',
      status: 'SENT',
      providerMessageId: 'wamid.sent',
    },
  ]);
});

test('records FAILED when the provider client throws', async () => {
  let recorded;
  const result = await dispatchOutboundMessage({
    input: { outboundMessageId: 'message-2' },
    env: { WHATSAPP_SEND_ENABLED: 'true' },
    content: { id: 'media-2' },
    client: {
      sendText: async () => {},
      sendImage: async () => { throw Object.assign(new Error('Rate limit reached'), { status: 429, providerCode: 4 }); },
    },
    claim: async () => ({ kind: 'claimed', message: {
      id: 'message-2',
      kind: 'CUSTOMER_IMAGE',
      recipient_provider_user_id: '201000000000',
      lease_token: 'lease-2',
    } }),
    recordResult: async (input) => { recorded = input; return { kind: 'recorded', status: 'FAILED' }; },
  });

  assert.equal(result.kind, 'failed');
  assert.deepEqual(recorded, {
    outboundMessageId: 'message-2',
    leaseToken: 'lease-2',
    status: 'FAILED',
    errorCode: 'META_4',
    errorMessage: 'Rate limit reached',
  });
});

test('returns the claim result without sending when another worker owns the lease', async () => {
  let sent = false;
  const result = await dispatchOutboundMessage({
    input: { outboundMessageId: 'message-3' },
    env: { WHATSAPP_SEND_ENABLED: 'true' },
    client: { sendText: async () => { sent = true; }, sendImage: async () => {} },
    claim: async () => ({ kind: 'not_claimed' }),
  });
  assert.deepEqual(result, { kind: 'not_claimed' });
  assert.equal(sent, false);
});

test('switches to approved template outside the 24-hour customer service window', async () => {
  let templateCall = null;
  let recorded = null;
  const result = await dispatchOutboundMessage({
    input: { outboundMessageId: 'message-tpl-1' },
    env: { WHATSAPP_SEND_ENABLED: 'true' },
    timestamp: '2026-12-26T12:00:00.000Z',
    deliveryPolicy: {
      lastCustomerActivityAt: '2026-12-25T10:00:00.000Z',
      templateName: 'card_delivery_ready',
      languageCode: 'ar',
      bodyParameters: ['order-123'],
    },
    client: {
      sendText: async () => { throw new Error('must not use free-form text'); },
      sendImage: async () => { throw new Error('must not use free-form image'); },
      sendTemplate: async (input) => {
        templateCall = input;
        return { providerMessageId: 'wamid.tpl-1' };
      },
    },
    claim: async () => ({
      kind: 'claimed',
      message: {
        id: 'message-tpl-1',
        kind: 'CUSTOMER_TEXT',
        recipient_provider_user_id: '201000000000',
        lease_token: 'lease-tpl-1',
      },
    }),
    recordResult: async (input) => {
      recorded = input;
      return { kind: 'recorded', status: 'SENT' };
    },
  });

  assert.equal(result.kind, 'sent');
  assert.equal(result.mode, 'template');
  assert.deepEqual(templateCall, {
    recipient: '201000000000',
    templateName: 'card_delivery_ready',
    languageCode: 'ar',
    bodyParameters: ['order-123'],
  });
  assert.equal(recorded.providerMessageId, 'wamid.tpl-1');
});

test('propagates non-retryable flag on auth errors so worker dead-letters safely', async () => {
  let recorded = null;
  const result = await dispatchOutboundMessage({
    input: { outboundMessageId: 'message-auth-1' },
    env: { WHATSAPP_SEND_ENABLED: 'true' },
    content: { body: 'hello' },
    client: {
      sendText: async () => {
        throw Object.assign(new Error('Invalid OAuth access token'), { status: 401, providerCode: 190, retryable: false });
      },
      sendImage: async () => {},
    },
    claim: async () => ({
      kind: 'claimed',
      message: {
        id: 'message-auth-1',
        kind: 'CUSTOMER_TEXT',
        recipient_provider_user_id: '201000000000',
        lease_token: 'lease-auth-1',
      },
    }),
    recordResult: async (input) => {
      recorded = input;
      return { kind: 'recorded', status: 'FAILED', deadLettered: true };
    },
  });

  assert.equal(result.kind, 'failed');
  assert.equal(result.retryable, false);
  assert.equal(recorded.retryable, false);
  assert.equal(recorded.errorCode, 'META_190');
});
