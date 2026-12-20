import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTemplatePayload,
  createWhatsAppCloudApiClient,
} from '../src/whatsapp_cloud_api.js';
import { resolveWhatsAppDeliveryMode } from '../src/whatsapp_delivery_policy.js';

const baseEnv = {
  WHATSAPP_GRAPH_VERSION: 'v25.0',
  WHATSAPP_PHONE_NUMBER_ID: 'phone-number-id-test',
  WHATSAPP_ACCESS_TOKEN: 'token-test',
};

test('allows free-form service messages inside the 24-hour window', () => {
  const mode = resolveWhatsAppDeliveryMode({
    lastCustomerActivityAt: '2026-12-20T10:00:00.000Z',
    now: '2026-12-20T20:00:00.000Z',
    templateName: null,
  });
  assert.equal(mode.mode, 'service');
  assert.equal(mode.expiresAt, '2026-12-21T10:00:00.000Z');
});

test('requires an approved template outside the 24-hour window', () => {
  const mode = resolveWhatsAppDeliveryMode({
    lastCustomerActivityAt: '2026-12-19T10:00:00.000Z',
    now: '2026-12-20T10:00:00.001Z',
    templateName: 'card_delivery_ar',
    languageCode: 'ar',
  });
  assert.deepEqual(mode, {
    mode: 'template',
    expiresAt: '2026-12-20T10:00:00.000Z',
    templateName: 'card_delivery_ar',
    languageCode: 'ar',
  });
});

test('rejects stale activity without a template and invalid timestamps', () => {
  assert.throws(() => resolveWhatsAppDeliveryMode({
    lastCustomerActivityAt: '2026-12-19T10:00:00.000Z',
    now: '2026-12-20T10:00:00.001Z',
  }), /template_name_required/);
  assert.throws(() => resolveWhatsAppDeliveryMode({
    lastCustomerActivityAt: 'not-a-date',
    now: '2026-12-20T10:00:00.000Z',
  }), /last_customer_activity_at_invalid/);
  assert.throws(() => resolveWhatsAppDeliveryMode({
    lastCustomerActivityAt: '2026-12-20T22:00:00.000Z',
    now: '2026-12-20T21:00:00.000Z',
  }), /customer_activity_in_future/);
});

test('builds a template payload with body parameters', () => {
  assert.deepEqual(buildTemplatePayload({
    recipient: '201000000000',
    templateName: 'card_delivery_ar',
    languageCode: 'ar',
    bodyParameters: ['user-1', 'temporary-value'],
  }), {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: '201000000000',
    type: 'template',
    template: {
      name: 'card_delivery_ar',
      language: { code: 'ar' },
      components: [{
        type: 'body',
        parameters: [
          { type: 'text', text: 'user-1' },
          { type: 'text', text: 'temporary-value' },
        ],
      }],
    },
  });
});

test('rejects invalid template identifiers and empty parameters', () => {
  assert.throws(() => buildTemplatePayload({
    recipient: '201000000000',
    templateName: 'Card Delivery',
  }), /template_name_invalid/);
  assert.throws(() => buildTemplatePayload({
    recipient: '201000000000',
    templateName: 'card_delivery_ar',
    bodyParameters: [''],
  }), /template_body_parameter_0_required/);
});

test('sends a template through the same official Messages endpoint', async () => {
  let request;
  const client = createWhatsAppCloudApiClient(baseEnv, async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.template' }] }), { status: 200 });
  });
  const result = await client.sendTemplate({
    recipient: '201000000000',
    templateName: 'card_delivery_ar',
    languageCode: 'ar',
  });
  assert.equal(result.providerMessageId, 'wamid.template');
  assert.equal(request.url, 'https://graph.facebook.com/v25.0/phone-number-id-test/messages');
  assert.equal(JSON.parse(request.options.body).type, 'template');
});
