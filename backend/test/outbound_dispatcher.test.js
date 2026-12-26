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
    kind: 'CUSTOMER_TEXT',
    recipient_provider_user_id: '201000000000',
    body: 'رد المحادثة المحفوظ',
  }), {
    kind: 'text',
    recipient: '201000000000',
    body: 'رد المحادثة المحفوظ',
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
      sendImage: async () => { throw Object.assign(new Error('Rate limit reached'), {
          status: 429,
          providerCode: 4,
          retryable: true,
          outcomeUnknown: false,
        }); },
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
    retryable: true,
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


test('records UNKNOWN and does not make an ambiguous provider failure retryable', async () => {
  let recorded;
  const result = await dispatchOutboundMessage({
    input: { outboundMessageId: 'message-unknown' },
    env: { WHATSAPP_SEND_ENABLED: 'true' },
    content: { body: 'بيانات الكارت' },
    client: {
      sendText: async () => {
        throw Object.assign(new Error('provider_network_error'), { outcomeUnknown: true });
      },
      sendImage: async () => {},
    },
    claim: async () => ({ kind: 'claimed', message: {
      id: 'message-unknown',
      kind: 'CUSTOMER_TEXT',
      recipient_provider_user_id: '201000000000',
      lease_token: 'lease-unknown',
    } }),
    recordResult: async (input) => {
      recorded = input;
      return { kind: 'recorded', status: 'UNKNOWN' };
    },
  });

  assert.equal(result.kind, 'unknown');
  assert.equal(recorded.status, 'UNKNOWN');
  assert.equal(recorded.leaseToken, 'lease-unknown');
});

test('does not record FAILED after Meta accepted but result persistence failed', async () => {
  let providerCalls = 0;
  let recordCalls = 0;
  const result = await dispatchOutboundMessage({
    input: { outboundMessageId: 'message-accepted' },
    env: { WHATSAPP_SEND_ENABLED: 'true' },
    content: { body: 'بيانات الكارت' },
    client: {
      sendText: async () => {
        providerCalls++;
        return { providerMessageId: 'wamid-accepted' };
      },
      sendImage: async () => {},
    },
    claim: async () => ({ kind: 'claimed', message: {
      id: 'message-accepted',
      kind: 'CUSTOMER_TEXT',
      recipient_provider_user_id: '201000000000',
      lease_token: 'lease-accepted',
    } }),
    recordResult: async () => {
      recordCalls++;
      throw new Error('database unavailable after provider acceptance');
    },
  });

  assert.equal(result.kind, 'unknown');
  assert.equal(result.reason, 'provider_accepted_result_not_persisted');
  assert.equal(providerCalls, 1);
  assert.equal(recordCalls, 1);
});


test('marks permanent provider rejection as non-retryable', async () => {
  let recorded;
  const result = await dispatchOutboundMessage({
    input: { outboundMessageId: 'message-auth' },
    env: { WHATSAPP_SEND_ENABLED: 'true' },
    content: { body: 'بيانات الكارت' },
    client: {
      sendText: async () => {
        throw Object.assign(new Error('Invalid OAuth access token'), {
          status: 401,
          retryable: false,
          outcomeUnknown: false,
        });
      },
      sendImage: async () => {},
    },
    claim: async () => ({ kind: 'claimed', message: {
      id: 'message-auth',
      kind: 'CUSTOMER_TEXT',
      recipient_provider_user_id: '201000000000',
      lease_token: 'lease-auth',
    } }),
    recordResult: async (input) => {
      recorded = input;
      return { kind: 'recorded', status: 'FAILED' };
    },
  });

  assert.equal(result.kind, 'failed');
  assert.equal(recorded.status, 'FAILED');
  assert.equal(recorded.retryable, false);
});
