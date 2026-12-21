import { claimOutboundMessage, recordOutboundResult } from './outbound.js';
import { isRetryableStatus } from './whatsapp_cloud_api.js';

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
  return 'PROVIDER_ERROR';
}

export async function dispatchOutboundMessage({
  input,
  env,
    client,
    content,
    composeContent,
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
  let providerResult;
  try {
    const resolvedContent = typeof composeContent === 'function'
      ? await composeContent({ message, env })
      : content;
    const providerInput = buildProviderInput(message, resolvedContent);
    providerResult = providerInput.kind === 'text'
      ? await client.sendText(providerInput)
      : await client.sendImage(providerInput);
  } catch (error) {
    const outcomeUnknown = error?.outcomeUnknown === true;
    const recorded = await recordResult({
      outboundMessageId: message.id,
      leaseToken: message.lease_token,
      status: outcomeUnknown ? 'UNKNOWN' : 'FAILED',
      retryable: error?.retryable === true || (error?.retryable !== false && isRetryableStatus(error?.status)),
      errorCode: providerErrorCode(error),
      errorMessage: error?.message,
    }, env, timestamp);
    return { kind: outcomeUnknown ? 'unknown' : 'failed', recorded };
  }

  try {
    const recorded = await recordResult({
      outboundMessageId: message.id,
      leaseToken: message.lease_token,
      status: 'SENT',
      providerMessageId: providerResult.providerMessageId,
    }, env, timestamp);
    if (recorded?.kind !== 'recorded') {
      // A provider acceptance is not a durable SENT result until the lease-bound
      // database write confirms both message and attempt state transitions.
      // The lease-expiry path quarantines unresolved outcomes conservatively.
      return { kind: 'unknown', reason: 'provider_accepted_result_not_persisted', recorded };
    }
    return { kind: 'sent', providerMessageId: providerResult.providerMessageId, recorded };
  } catch {
    // Meta accepted the request but persistence failed. Lease expiry will quarantine it.
    return { kind: 'unknown', reason: 'provider_accepted_result_not_persisted' };
  }
}
