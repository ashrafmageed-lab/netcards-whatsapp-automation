import { claimOutboundMessage, recordOutboundResult } from './outbound.js';
import { resolveWhatsAppDeliveryMode } from './whatsapp_delivery_policy.js';

function requiredString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${name}_required`);
  return value.trim();
}

export function buildProviderInput(message, content = {}) {
  if (!message || typeof message !== 'object') throw new Error('message_required');
  const recipient = requiredString(message.recipient_provider_user_id, 'recipient');
  if (message.kind === 'CUSTOMER_TEXT' || message.kind === 'ADMIN_NOTIFICATION') {
    return {
      kind: 'text',
      recipient,
      body: requiredString(content.body, 'text_body'),
      previewUrl: content.previewUrl === true,
    };
  }
  if (message.kind === 'CUSTOMER_IMAGE') {
    const image = {
      kind: 'image',
      recipient,
      id: content.id,
      link: content.link,
    };
    if (content.caption !== undefined) image.caption = content.caption;
    return image;
  }
  throw new Error('unsupported_outbound_kind');
}

function providerErrorCode(error) {
  if (error?.providerCode !== null && error?.providerCode !== undefined) {
    return `META_${error.providerCode}`;
  }
  if (error?.status) return `HTTP_${error.status}`;
  if (typeof error?.code === 'string' && error.code.trim() !== '') return error.code.trim();
  return 'PROVIDER_ERROR';
}

function isRetryableError(error) {
  if (error && typeof error.retryable === 'boolean') return error.retryable;
  const message = error instanceof Error ? error.message : '';
  if (
    message.startsWith('template_')
    || message.startsWith('card_delivery_')
    || message === 'card_password_decryption_failed'
    || message === 'whatsapp_template_sender_required'
  ) {
    return false;
  }
  return true;
}

export async function dispatchOutboundMessage({
  input,
  env,
  client,
  content,
  composeContent,
  deliveryPolicy,
  timestamp,
  claim = claimOutboundMessage,
  recordResult = recordOutboundResult,
}) {
  if (env?.WHATSAPP_SEND_ENABLED !== 'true') {
    return { kind: 'disabled', reason: 'whatsapp_send_disabled' };
  }
  if (!client || typeof client.sendText !== 'function' || typeof client.sendImage !== 'function') {
    throw new Error('whatsapp_client_required');
  }

  const claimed = await claim(input, env, timestamp);
  if (claimed.kind !== 'claimed') return claimed;

  const message = claimed.message;
  try {
    let deliveryMode = { mode: 'service' };
    if (deliveryPolicy && deliveryPolicy.lastCustomerActivityAt) {
      deliveryMode = resolveWhatsAppDeliveryMode({
        lastCustomerActivityAt: deliveryPolicy.lastCustomerActivityAt,
        now: timestamp ?? new Date().toISOString(),
        templateName: deliveryPolicy.templateName,
        languageCode: deliveryPolicy.languageCode,
      });
    }

    const resolvedContent = typeof composeContent === 'function'
      ? await composeContent({ message, env, deliveryMode })
      : content;

    let result;
    if (deliveryMode.mode === 'template') {
      if (typeof client.sendTemplate !== 'function') {
        throw Object.assign(new Error('whatsapp_template_sender_required'), { retryable: false });
      }
      result = await client.sendTemplate({
        recipient: requiredString(message.recipient_provider_user_id, 'recipient'),
        templateName: deliveryMode.templateName,
        languageCode: deliveryMode.languageCode,
        bodyParameters: resolvedContent?.bodyParameters ?? deliveryPolicy?.bodyParameters ?? [],
      });
    } else {
      const providerInput = buildProviderInput(message, resolvedContent);
      result = providerInput.kind === 'text'
        ? await client.sendText(providerInput)
        : await client.sendImage(providerInput);
    }

    const recorded = await recordResult({
      outboundMessageId: message.id,
      leaseToken: message.lease_token,
      status: 'SENT',
      providerMessageId: result.providerMessageId,
    }, env, timestamp);
    return { kind: 'sent', mode: deliveryMode.mode, providerMessageId: result.providerMessageId, recorded };
  } catch (error) {
    const failedPayload = {
      outboundMessageId: message.id,
      leaseToken: message.lease_token,
      status: 'FAILED',
      errorCode: providerErrorCode(error),
      errorMessage: error?.message,
    };
    if (error && typeof error.retryable === 'boolean') {
      failedPayload.retryable = error.retryable;
    } else if (!isRetryableError(error)) {
      failedPayload.retryable = false;
    }
    const recorded = await recordResult(failedPayload, env, timestamp);
    return { kind: 'failed', retryable: failedPayload.retryable !== false, recorded };
  }
}
