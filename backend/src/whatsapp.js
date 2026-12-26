import { sha256Hex } from './security.js';
import { normalizeDeliveryStatus } from './delivery_status.js';

function findContactName(contacts, waId, fromUserId) {
  if (!Array.isArray(contacts) || contacts.length === 0) return null;
  const matched = contacts.find((contact) => (
    (waId && contact?.wa_id === waId)
    || (fromUserId && contact?.user_id === fromUserId)
  ));
  return matched?.profile?.name ?? (contacts.length === 1 ? contacts[0]?.profile?.name ?? null : null);
}

export async function normalizeWebhookEvents(payload) {
  const raw = JSON.stringify(payload);
  const payloadHash = await sha256Hex(raw);
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];
  const events = [];

  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const value = change?.value ?? {};
      const contacts = Array.isArray(value.contacts) ? value.contacts : [];
      const messages = Array.isArray(value.messages) ? value.messages : [];
      const statuses = Array.isArray(value.statuses) ? value.statuses : [];

      for (const message of messages) {
        const providerUserId = message?.from_user_id ?? message?.from ?? null;
        const waId = message?.from ?? null;
        const eventHash = await sha256Hex(JSON.stringify(message));
        const providerEventId = message?.id
          ? `message:${message.id}`
          : `message:${entry?.id ?? 'unknown'}:${eventHash.slice(0, 16)}`;

        events.push({
          providerEventId,
          payloadHash,
          eventType: `message.${message?.type ?? 'unknown'}`,
          providerUserId,
          waId,
          displayName: findContactName(contacts, waId, message?.from_user_id),
          messageText: message?.type === 'text' ? message.text?.body ?? '' : null,
          deliveryStatus: null,
        });
      }

      for (const status of statuses) {
        const deliveryStatus = normalizeDeliveryStatus(status);
        const eventHash = await sha256Hex(JSON.stringify(status));
        const providerEventId = status?.id
          ? `status:${status.id}:${status.status ?? 'unknown'}`
          : `status:${entry?.id ?? 'unknown'}:${eventHash.slice(0, 16)}`;

        events.push({
          providerEventId,
          payloadHash,
          eventType: `status.${status?.status ?? 'unknown'}`,
          providerUserId: null,
          waId: null,
          displayName: null,
          messageText: null,
          deliveryStatus,
        });
      }

      if (messages.length === 0 && statuses.length === 0) {
        const changeHash = await sha256Hex(JSON.stringify(change));
        events.push({
          providerEventId: entry?.id
            ? `entry:${entry.id}:${change?.field ?? 'unknown'}:${events.length === 0 && entries.length === 1 && changes.length === 1 ? payloadHash.slice(0, 16) : changeHash.slice(0, 16)}`
            : `payload:${changeHash}`,
          payloadHash,
          eventType: 'unknown',
          providerUserId: null,
          waId: null,
          displayName: findContactName(contacts, null, null),
          messageText: null,
          deliveryStatus: null,
        });
      }
    }
  }

  if (events.length === 0) {
    const fallbackEntry = entries[0];
    events.push({
      providerEventId: fallbackEntry?.id
        ? `entry:${fallbackEntry.id}:unknown:${payloadHash.slice(0, 16)}`
        : `payload:${payloadHash}`,
      payloadHash,
      eventType: 'unknown',
      providerUserId: null,
      waId: null,
      displayName: null,
      messageText: null,
      deliveryStatus: null,
    });
  }

  return events;
}

export async function normalizeWebhookEvent(payload) {
  const [first] = await normalizeWebhookEvents(payload);
  return first;
}
