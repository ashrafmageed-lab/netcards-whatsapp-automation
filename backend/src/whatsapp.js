import { sha256Hex } from './security.js';
import { normalizeDeliveryStatus } from './delivery_status.js';

export async function normalizeWebhookEvent(payload) {
  const raw = JSON.stringify(payload);
  const payloadHash = await sha256Hex(raw);
  const entry = payload?.entry?.[0];
  const change = entry?.changes?.[0];
  const value = change?.value ?? {};
  const message = value.messages?.[0];
  const status = value.statuses?.[0];
  const deliveryStatus = normalizeDeliveryStatus(status);

  const providerEventId = message?.id
    ? `message:${message.id}`
    : status?.id
      ? `status:${status.id}:${status.status ?? 'unknown'}`
      : entry?.id
        ? `entry:${entry.id}:${change?.field ?? 'unknown'}:${payloadHash.slice(0, 16)}`
        : `payload:${payloadHash}`;

  return {
    providerEventId,
    payloadHash,
    eventType: message ? `message.${message.type ?? 'unknown'}` : status ? `status.${status.status ?? 'unknown'}` : 'unknown',
    providerUserId: message?.from_user_id ?? message?.from ?? null,
    waId: message?.from ?? null,
    displayName: value.contacts?.[0]?.profile?.name ?? null,
    messageText: message?.type === 'text' ? message.text?.body ?? '' : null,
    deliveryStatus,
  };
}
