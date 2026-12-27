const DELIVERY_STATUSES = new Set(['SENT', 'DELIVERED', 'READ', 'FAILED']);
const MAX_PROVIDER_ERROR_LENGTH = 1000;

export function normalizeDeliveryStatus(status) {
  if (!status || typeof status !== 'object') return null;
  if (typeof status.id !== 'string' || status.id.trim() === '') return null;
  const value = typeof status.status === 'string' ? status.status.toUpperCase() : null;
  if (!DELIVERY_STATUSES.has(value)) return null;
  const rawTimestamp = status.timestamp;
  const numericTimestamp = rawTimestamp === undefined || rawTimestamp === null ? null : Number(rawTimestamp);
  const date = numericTimestamp === null || !Number.isFinite(numericTimestamp)
    ? null
    : new Date(numericTimestamp * 1000);
  const timestamp = date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
  const error = status.errors?.[0];
  const errorCode = error?.code === undefined || error?.code === null ? null : String(error.code);
  const errorMessage = error?.title || error?.message || null;
  return {
    providerMessageId: status.id,
    status: value,
    recipientProviderUserId: status.recipient_id ?? null,
    timestamp,
    errorCode,
    errorMessage: errorMessage ? String(errorMessage).slice(0, MAX_PROVIDER_ERROR_LENGTH) : null,
  };
}

export async function applyDeliveryStatus(event, env, updatedAt = new Date().toISOString()) {
  const delivery = event?.deliveryStatus ?? event;
  if (!delivery || !DELIVERY_STATUSES.has(delivery.status)) return { kind: 'ignored' };
  const lastError = delivery.status === 'FAILED'
    ? [delivery.errorCode, delivery.errorMessage].filter(Boolean).join(': ').slice(0, MAX_PROVIDER_ERROR_LENGTH) || 'provider_delivery_failed'
    : null;
  const result = await env.DB.prepare(`
    UPDATE outbound_messages
    SET status = CASE
        WHEN ? = 'READ' THEN 'READ'
        WHEN ? = 'DELIVERED' AND status <> 'READ' THEN 'DELIVERED'
        WHEN ? = 'SENT' AND status NOT IN ('FAILED', 'DELIVERED', 'READ') THEN 'SENT'
        WHEN ? = 'FAILED' AND status NOT IN ('DELIVERED', 'READ') THEN 'FAILED'
        ELSE status
      END,
      last_error = CASE WHEN ? = 'FAILED' THEN ? ELSE last_error END,
      updated_at = ?
    WHERE provider_message_id = ?
  `).bind(
    delivery.status,
    delivery.status,
    delivery.status,
    delivery.status,
    delivery.status,
    lastError,
    updatedAt,
    delivery.providerMessageId,
  ).run();
  return {
    kind: Number(result?.meta?.changes ?? 0) === 1 ? 'updated' : 'not_found',
    providerMessageId: delivery.providerMessageId,
    status: delivery.status,
  };
}

export { DELIVERY_STATUSES };
