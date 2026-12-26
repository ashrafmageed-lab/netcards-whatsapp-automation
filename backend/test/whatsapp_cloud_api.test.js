import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildImagePayload,
  buildTextPayload,
  createWhatsAppCloudApiClient,
  WhatsAppCloudApiError,
} from '../src/whatsapp_cloud_api.js';

const env = {
  WHATSAPP_GRAPH_VERSION: 'v25.0',
  WHATSAPP_PHONE_NUMBER_ID: 'phone-number-id-test',
  WHATSAPP_ACCESS_TOKEN: 'token-that-must-not-leak',
};

test('builds the official text message payload', () => {
  assert.deepEqual(buildTextPayload({
    recipient: '201000000000',
    body: 'رسالة اختبار',
  }), {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: '201000000000',
    type: 'text',
    text: { preview_url: false, body: 'رسالة اختبار' },
  });
});

test('builds an image payload by media id or public link', () => {
  assert.deepEqual(buildImagePayload({
    recipient: '201000000000',
    id: 'media-123',
    caption: 'الكارت',
  }), {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: '201000000000',
    type: 'image',
    image: { id: 'media-123', caption: 'الكارت' },
  });

  assert.deepEqual(buildImagePayload({
    recipient: '201000000000',
    link: 'https://cdn.example.test/card.png',
  }).image, { link: 'https://cdn.example.test/card.png' });
});

test('rejects incomplete or ambiguous image input', () => {
  assert.throws(() => buildImagePayload({ recipient: '201000000000' }), /image_id_or_link_required/);
  assert.throws(() => buildImagePayload({
    recipient: '201000000000',
    id: 'media-123',
    link: 'https://cdn.example.test/card.png',
  }), /image_id_or_link_required/);
});

test('sends text through the official endpoint and returns provider message id', async () => {
  const calls = [];
  const client = createWhatsAppCloudApiClient(env, async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({
      messaging_product: 'whatsapp',
      contacts: [{ input: '201000000000', wa_id: '201000000000' }],
      messages: [{ id: 'wamid.test-text' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });

  const result = await client.sendText({ recipient: '201000000000', body: 'مرحبا' });
  assert.equal(result.providerMessageId, 'wamid.test-text');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://graph.facebook.com/v25.0/phone-number-id-test/messages');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.authorization, `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`);
  assert.deepEqual(JSON.parse(calls[0].options.body), buildTextPayload({
    recipient: '201000000000',
    body: 'مرحبا',
  }));
});

test('sends an image through the official endpoint', async () => {
  let request;
  const client = createWhatsAppCloudApiClient(env, async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.test-image' }] }), { status: 200 });
  });

  const result = await client.sendImage({
    recipient: '201000000000',
    id: 'media-123',
    caption: 'صورة',
  });
  assert.equal(result.providerMessageId, 'wamid.test-image');
  assert.deepEqual(JSON.parse(request.options.body).image, { id: 'media-123', caption: 'صورة' });
});

test('classifies provider rate limits as retryable without exposing the access token', async () => {
  const client = createWhatsAppCloudApiClient(env, async () => new Response(JSON.stringify({
    error: {
      message: 'Rate limit reached',
      type: 'OAuthException',
      code: 4,
      fbtrace_id: 'trace-123',
    },
  }), { status: 429 }));

  await assert.rejects(
    client.sendText({ recipient: '201000000000', body: 'اختبار' }),
    (error) => {
      assert.ok(error instanceof WhatsAppCloudApiError);
      assert.equal(error.status, 429);
      assert.equal(error.providerCode, 4);
      assert.equal(error.providerType, 'OAuthException');
      assert.equal(error.providerFbTraceId, 'trace-123');
      assert.equal(error.retryable, true);
      assert.equal(error.outcomeUnknown, false);
      assert.equal(error.message, 'Rate limit reached');
      assert.equal(error.message.includes(env.WHATSAPP_ACCESS_TOKEN), false);
      return true;
    },
  );
});

test('classifies authentication errors as non-retryable', async () => {
  const client = createWhatsAppCloudApiClient(env, async () => new Response(JSON.stringify({
    error: { message: 'Invalid OAuth access token', code: 190 },
  }), { status: 401 }));

  await assert.rejects(
    client.sendText({ recipient: '201000000000', body: 'اختبار' }),
    (error) => error instanceof WhatsAppCloudApiError
      && error.status === 401
      && error.providerCode === 190
      && error.retryable === false
      && error.outcomeUnknown === false,
  );
});

test('network failures are retryable and do not include request secrets', async () => {
  const client = createWhatsAppCloudApiClient(env, async () => {
    throw new Error(`socket failed for ${env.WHATSAPP_ACCESS_TOKEN}`);
  });

  await assert.rejects(
    client.sendText({ recipient: '201000000000', body: 'اختبار' }),
    (error) => error instanceof WhatsAppCloudApiError
      && error.message === 'provider_network_error'
      && error.retryable === true
      && error.outcomeUnknown === true
      && !error.message.includes(env.WHATSAPP_ACCESS_TOKEN),
  );
});


test('successful HTTP response without a provider message id is ambiguous', async () => {
  const client = createWhatsAppCloudApiClient(env, async () => new Response(
    JSON.stringify({ messaging_product: 'whatsapp' }),
    { status: 200 },
  ));

  await assert.rejects(
    client.sendText({ recipient: '201000000000', body: 'اختبار' }),
    (error) => error instanceof WhatsAppCloudApiError
      && error.outcomeUnknown === true
      && error.message === 'provider_response_missing_message_id',
  );
});

test('provider server errors are classified as ambiguous', async () => {
  const client = createWhatsAppCloudApiClient(env, async () => new Response(
    JSON.stringify({ error: { message: 'Temporary provider error' } }),
    { status: 503 },
  ));

  await assert.rejects(
    client.sendText({ recipient: '201000000000', body: 'اختبار' }),
    (error) => error instanceof WhatsAppCloudApiError
      && error.retryable === true
      && error.outcomeUnknown === true,
  );
});
