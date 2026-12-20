import { normalizeWebhookEvent } from './whatsapp.js';
import { sha256Hex, timingSafeEqual, verifyMetaSignature } from './security.js';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function unauthorized() {
  return json({ error: 'unauthorized' }, 401);
}

function requireAdmin(request, env) {
  const expected = env.ADMIN_API_SECRET;
  const authorization = request.headers.get('authorization') ?? '';
  const provided = authorization.startsWith('Bearer ')
    ? authorization.slice('Bearer '.length)
    : '';
  return Boolean(expected && provided && timingSafeEqual(provided, expected));
}

function now() {
  return new Date().toISOString();
}

async function verifyWebhook(request, env) {
  const mode = new URL(request.url).searchParams.get('hub.mode');
  const token = new URL(request.url).searchParams.get('hub.verify_token');
  const challenge = new URL(request.url).searchParams.get('hub.challenge');
  if (mode !== 'subscribe' || !token || !env.WHATSAPP_VERIFY_TOKEN || !challenge) {
    return json({ error: 'invalid verification request' }, 400);
  }
  if (!timingSafeEqual(token, env.WHATSAPP_VERIFY_TOKEN)) {
    return json({ error: 'verification failed' }, 403);
  }
  return new Response(challenge, { status: 200, headers: { 'content-type': 'text/plain' } });
}

async function receiveWebhook(request, env) {
  const rawBody = await request.text();
  const signature = request.headers.get('x-hub-signature-256');
  const allowUnsignedDevelopment = env.ALLOW_UNSIGNED_WEBHOOKS === 'true';
  if (!allowUnsignedDevelopment) {
    const valid = await verifyMetaSignature(rawBody, signature, env.WHATSAPP_APP_SECRET);
    if (!valid) return json({ error: 'invalid signature' }, 401);
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ error: 'invalid json' }, 400);
  }

  const event = await normalizeWebhookEvent(payload);
  const timestamp = now();
  const result = await env.DB.prepare(`
    INSERT OR IGNORE INTO message_events
      (provider_event_id, payload_hash, event_type, payload_json, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(
    event.providerEventId,
    event.payloadHash,
    event.eventType,
    rawBody,
    timestamp,
    timestamp,
  ).run();

  if (result.meta.changes === 0) {
    await env.DB.prepare(`
      UPDATE message_events SET last_seen_at = ? WHERE provider_event_id = ?
    `).bind(timestamp, event.providerEventId).run();
    return json({ ok: true, duplicate: true });
  }

  await env.DB.prepare(`
    INSERT INTO audit_logs(actor_type, actor_id, action, entity_type, entity_id, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(
    'WHATSAPP',
    event.providerUserId,
    'WEBHOOK_RECEIVED',
    'MESSAGE_EVENT',
    event.providerEventId,
    JSON.stringify({ eventType: event.eventType }),
    timestamp,
  ).run();

  // Phase 1 intentionally records only. No card is claimed and no message is sent.
  return json({ ok: true, recorded: true });
}

async function listCategories(request, env) {
  if (!requireAdmin(request, env)) return unauthorized();
  const result = await env.DB.prepare(`
    SELECT c.id, c.name, c.color_argb, c.sort_order, c.active,
      COALESCE(SUM(CASE WHEN cards.status = 'AVAILABLE' THEN 1 ELSE 0 END), 0) AS available_count,
      COALESCE(SUM(CASE WHEN cards.status IN ('ISSUED', 'DELIVERY_PENDING', 'DELIVERED') THEN 1 ELSE 0 END), 0) AS issued_count
    FROM categories c
    LEFT JOIN cards ON cards.category_id = c.id
    GROUP BY c.id
    ORDER BY c.sort_order ASC, c.id ASC
  `).all();
  return json({ categories: result.results });
}

async function listInventory(request, env) {
  if (!requireAdmin(request, env)) return unauthorized();
  const result = await env.DB.prepare(`
    SELECT c.id, c.name, c.active,
      COALESCE(SUM(CASE WHEN cards.status = 'AVAILABLE' THEN 1 ELSE 0 END), 0) AS available_count,
      COALESCE(SUM(CASE WHEN cards.status = 'TRASH' THEN 1 ELSE 0 END), 0) AS trash_count,
      COALESCE(SUM(CASE WHEN cards.status IN ('ISSUED', 'DELIVERY_PENDING', 'DELIVERED', 'DELIVERY_FAILED') THEN 1 ELSE 0 END), 0) AS issued_or_delivery_count
    FROM categories c
    LEFT JOIN cards ON cards.category_id = c.id
    GROUP BY c.id
    ORDER BY c.sort_order ASC, c.id ASC
  `).all();
  return json({ inventory: result.results });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (request.method === 'GET' && url.pathname === '/health') {
        return json({ ok: true, service: 'netcards-backend', phase: 'phase-1-record-only' });
      }
      if (request.method === 'GET' && url.pathname === '/webhooks/whatsapp') {
        return verifyWebhook(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/webhooks/whatsapp') {
        return receiveWebhook(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/api/admin/categories') {
        return listCategories(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/api/admin/inventory') {
        return listInventory(request, env);
      }
      return json({ error: 'not found' }, 404);
    } catch (error) {
      console.error('request_failed', error instanceof Error ? error.message : 'unknown');
      return json({ error: 'internal server error' }, 500);
    }
  },
};

export { listCategories, listInventory, normalizeWebhookEvent, sha256Hex, verifyMetaSignature };
