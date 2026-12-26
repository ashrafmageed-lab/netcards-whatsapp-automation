import { buildTemplatePayload } from './whatsapp_delivery_policy.js';

const DEFAULT_GRAPH_VERSION = 'v25.0';
const MAX_ERROR_MESSAGE_LENGTH = 500;

function requiredString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name}_required`);
  }
  return value.trim();
}

function optionalString(value, name) {
  if (value === undefined || value === null) return null;
  return requiredString(value, name);
}

function normalizeConfig(env) {
  return {
    graphVersion: requiredString(env.WHATSAPP_GRAPH_VERSION || DEFAULT_GRAPH_VERSION, 'whatsapp_graph_version'),
    phoneNumberId: requiredString(env.WHATSAPP_PHONE_NUMBER_ID, 'whatsapp_phone_number_id'),
    accessToken: requiredString(env.WHATSAPP_ACCESS_TOKEN, 'whatsapp_access_token'),
  };
}

function normalizeRecipient(input) {
  const recipient = requiredString(input, 'recipient');
  if (recipient.length > 200) throw new Error('recipient_too_long');
  return recipient;
}

function boundedMessage(value) {
  return String(value ?? 'provider request failed').slice(0, MAX_ERROR_MESSAGE_LENGTH);
}

function isRetryableStatus(status) {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

export class WhatsAppCloudApiError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'WhatsAppCloudApiError';
    this.status = details.status ?? null;
    this.providerCode = details.providerCode ?? null;
    this.providerType = details.providerType ?? null;
    this.providerFbTraceId = details.providerFbTraceId ?? null;
    this.retryable = details.retryable ?? false;
  }
}

async function parseProviderResponse(response) {
  const raw = await response.text();
  let body = null;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {
    body = null;
  }
  return { raw, body };
}

function extractProviderError(body, fallback) {
  const error = body?.error;
  return {
    message: boundedMessage(error?.message || fallback),
    providerCode: error?.code ?? null,
    providerType: error?.type ?? null,
    providerFbTraceId: error?.fbtrace_id ?? null,
  };
}

function extractProviderMessageId(body) {
  const messageId = body?.messages?.[0]?.id;
  if (typeof messageId !== 'string' || messageId.trim() === '') {
    throw new WhatsAppCloudApiError('provider_response_missing_message_id', {
      status: 502,
      retryable: false,
    });
  }
  return messageId;
}

export function buildTextPayload({ recipient, body, previewUrl = false }) {
  const normalizedRecipient = normalizeRecipient(recipient);
  const text = requiredString(body, 'text_body');
  if (text.length > 4096) throw new Error('text_body_too_long');
  if (typeof previewUrl !== 'boolean') throw new Error('preview_url_must_be_boolean');
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: normalizedRecipient,
    type: 'text',
    text: { preview_url: previewUrl, body: text },
  };
}

export function buildImagePayload({ recipient, id, link, caption }) {
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: normalizeRecipient(recipient),
    type: 'image',
    image: {},
  };
  const mediaId = optionalString(id, 'image_id');
  const mediaLink = optionalString(link, 'image_link');
  if ((mediaId && mediaLink) || (!mediaId && !mediaLink)) {
    throw new Error('image_id_or_link_required');
  }
  if (mediaId) payload.image.id = mediaId;
  if (mediaLink) payload.image.link = mediaLink;
  if (caption !== undefined && caption !== null) {
    const normalizedCaption = requiredString(caption, 'image_caption');
    if (normalizedCaption.length > 1024) throw new Error('image_caption_too_long');
    payload.image.caption = normalizedCaption;
  }
  return payload;
}

export { buildTemplatePayload };

export function createWhatsAppCloudApiClient(env, fetchImpl = globalThis.fetch) {
  const config = normalizeConfig(env);
  if (typeof fetchImpl !== 'function') throw new Error('fetch_required');
  const endpoint = `https://graph.facebook.com/${encodeURIComponent(config.graphVersion)}/${encodeURIComponent(config.phoneNumberId)}/messages`;

  async function send(payload) {
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${config.accessToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(payload),
      });
    } catch {
      throw new WhatsAppCloudApiError('provider_network_error', {
        retryable: true,
      });
    }

    const { raw, body } = await parseProviderResponse(response);
    if (!response.ok) {
      const providerError = extractProviderError(body, raw || `HTTP ${response.status}`);
      throw new WhatsAppCloudApiError(providerError.message, {
        status: response.status,
        providerCode: providerError.providerCode,
        providerType: providerError.providerType,
        providerFbTraceId: providerError.providerFbTraceId,
        retryable: isRetryableStatus(response.status),
      });
    }

    return {
      providerMessageId: extractProviderMessageId(body),
      response: body,
    };
  }

  const mediaEndpoint = `https://graph.facebook.com/${encodeURIComponent(config.graphVersion)}/${encodeURIComponent(config.phoneNumberId)}/media`;

  async function uploadMedia({ bytes, mimeType = 'image/png', filename = 'voucher.png' }) {
    if (!(bytes instanceof Uint8Array) && !(bytes instanceof ArrayBuffer)) {
      throw new Error('media_bytes_required');
    }
    const safeMimeType = requiredString(mimeType, 'media_mime_type');
    const safeFilename = requiredString(filename, 'media_filename');
    const formData = new FormData();
    formData.append('messaging_product', 'whatsapp');
    formData.append('type', safeMimeType);
    formData.append('file', new Blob([bytes], { type: safeMimeType }), safeFilename);

    let response;
    try {
      response = await fetchImpl(mediaEndpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${config.accessToken}`,
          accept: 'application/json',
        },
        body: formData,
      });
    } catch {
      throw new WhatsAppCloudApiError('provider_network_error', {
        retryable: true,
      });
    }

    const { raw, body } = await parseProviderResponse(response);
    if (!response.ok) {
      const providerError = extractProviderError(body, raw || `HTTP ${response.status}`);
      throw new WhatsAppCloudApiError(providerError.message, {
        status: response.status,
        providerCode: providerError.providerCode,
        providerType: providerError.providerType,
        providerFbTraceId: providerError.providerFbTraceId,
        retryable: isRetryableStatus(response.status),
      });
    }

    const mediaId = body?.id;
    if (typeof mediaId !== 'string' || mediaId.trim() === '') {
      throw new WhatsAppCloudApiError('provider_response_missing_media_id', {
        status: 502,
        retryable: false,
      });
    }
    return { mediaId, response: body };
  }

  return Object.freeze({
    async sendText(input) {
      return send(buildTextPayload(input));
    },
    async sendImage(input) {
      return send(buildImagePayload(input));
    },
    async sendTemplate(input) {
      return send(buildTemplatePayload(input));
    },
    uploadMedia,
  });
}

export { DEFAULT_GRAPH_VERSION, isRetryableStatus };
