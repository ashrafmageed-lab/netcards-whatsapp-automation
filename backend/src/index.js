import { normalizeWebhookEvent, normalizeWebhookEvents } from './whatsapp.js';
import { applyDeliveryStatus } from './delivery_status.js';
import { assertProductionSafeConfig, loadRuntimeConfig } from './runtime_config.js';
import { sha256Hex, timingSafeEqual, verifyMetaSignature } from './security.js';
import {
  SESSION_STATES,
  categoryMenu,
  confirmationMessage,
  isConfirmCommand,
  isResetCommand,
  isStartCommand,
  orderIssuedMessage,
  parseCategorySelection,
  parsePaymentMethod,
  paymentMenu,
} from './conversation.js';
import { confirmOrder, reserveCard } from './orders.js';
import { claimOutboundMessage, recordOutboundResult } from './outbound.js';
import {
  getOperationsSummary,
  listOperationsAttempts,
  listOperationsMessages,
  requeueDeadLetterMessage,
} from './operations.js';
import { operationsDashboardHtml } from './operations_dashboard.js';

class ConfigurationError extends Error {
  constructor(code) {
    super(code);
    this.name = 'ConfigurationError';
    this.code = code;
  }
}

function getRuntimeConfig(env) {
  try {
    const config = loadRuntimeConfig(env);
    assertProductionSafeConfig(config);
    return config;
  } catch (error) {
    const code = error instanceof Error ? error.message : 'invalid_runtime_config';
    throw new ConfigurationError(code);
  }
}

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
  const config = getRuntimeConfig(env);
  const expected = config.secrets.adminApiSecret;
  const authorization = request.headers.get('authorization') ?? '';
  const provided = authorization.startsWith('Bearer ')
    ? authorization.slice('Bearer '.length)
    : '';
  return Boolean(expected && provided && timingSafeEqual(provided, expected));
}

function now() {
  return new Date().toISOString();
}

const SESSION_TTL_MS = 30 * 60 * 1000;

function expiresAt(timestamp) {
  return new Date(Date.parse(timestamp) + SESSION_TTL_MS).toISOString();
}

async function loadAvailableCategories(env) {
  const result = await env.DB.prepare(`
    SELECT c.id, c.name,
      COALESCE(SUM(CASE WHEN cards.status = 'AVAILABLE' THEN 1 ELSE 0 END), 0) AS available_count
    FROM categories c
    LEFT JOIN cards ON cards.category_id = c.id
    WHERE c.active = 1
    GROUP BY c.id
    HAVING available_count > 0
    ORDER BY c.sort_order ASC, c.id ASC
  `).all();
  return result.results;
}

async function upsertCustomerAndLoadSession(event, env, timestamp) {
  const customerId = `customer_${crypto.randomUUID()}`;
  await env.DB.prepare(`
    INSERT INTO customers(id, provider_user_id, wa_id, display_name, last_seen_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider_user_id) DO UPDATE SET
      wa_id = COALESCE(excluded.wa_id, customers.wa_id),
      display_name = COALESCE(excluded.display_name, customers.display_name),
      last_seen_at = excluded.last_seen_at,
      updated_at = excluded.updated_at
  `).bind(
    customerId,
    event.providerUserId,
    event.waId,
    event.displayName,
    timestamp,
    timestamp,
    timestamp,
  ).run();

  const customer = await env.DB.prepare(
    'SELECT id FROM customers WHERE provider_user_id = ?',
  ).bind(event.providerUserId).first();
  if (!customer) throw new Error('customer_upsert_failed');

  const session = await env.DB.prepare(`
    SELECT customer_id, state, selected_category_id, payment_method_claim, expires_at
    FROM conversation_sessions WHERE customer_id = ?
  `).bind(customer.id).first();
  return { customerId: customer.id, session };
}

async function saveSession(env, customerId, state, selectedCategoryId, paymentMethodClaim, timestamp) {
  await env.DB.prepare(`
    INSERT INTO conversation_sessions(
      customer_id, state, selected_category_id, payment_method_claim, expires_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(customer_id) DO UPDATE SET
      state = excluded.state,
      selected_category_id = excluded.selected_category_id,
      payment_method_claim = excluded.payment_method_claim,
      expires_at = excluded.expires_at,
      updated_at = excluded.updated_at
  `).bind(
    customerId,
    state,
    selectedCategoryId,
    paymentMethodClaim,
    expiresAt(timestamp),
    timestamp,
  ).run();
}

async function processConversation(event, env, timestamp) {
  if (!event.providerUserId || event.eventType !== 'message.text') return null;

  const { customerId, session } = await upsertCustomerAndLoadSession(event, env, timestamp);
  const expired = session?.expires_at && Date.parse(session.expires_at) <= Date.parse(timestamp);
  const state = expired ? SESSION_STATES.START : session?.state ?? SESSION_STATES.START;
  const text = event.messageText ?? '';

  if (isResetCommand(text)) {
    await saveSession(env, customerId, SESSION_STATES.START, null, null, timestamp);
    return { state: SESSION_STATES.START, replyPreview: 'تم إلغاء الجلسة. أرسل «ابدأ» لعرض الفئات.' };
  }

  if (state === SESSION_STATES.START || isStartCommand(text)) {
    const categories = await loadAvailableCategories(env);
    await saveSession(env, customerId, SESSION_STATES.SELECT_CATEGORY, null, null, timestamp);
    return { state: SESSION_STATES.SELECT_CATEGORY, replyPreview: categoryMenu(categories) };
  }

  if (state === SESSION_STATES.SELECT_CATEGORY) {
    const categories = await loadAvailableCategories(env);
    const selected = parseCategorySelection(text, categories);
    if (!selected) {
      return { state, replyPreview: `اختيار غير مفهوم.\n${categoryMenu(categories)}` };
    }
    await saveSession(env, customerId, SESSION_STATES.PAYMENT_METHOD, selected.id, null, timestamp);
    return { state: SESSION_STATES.PAYMENT_METHOD, replyPreview: `اخترت فئة ${selected.name}.\n${paymentMenu()}` };
  }

  if (state === SESSION_STATES.PAYMENT_METHOD) {
    const paymentMethod = parsePaymentMethod(text);
    if (!paymentMethod) return { state, replyPreview: paymentMenu() };
    const category = await env.DB.prepare('SELECT id, name FROM categories WHERE id = ?')
      .bind(session.selected_category_id).first();
    if (!category) {
      await saveSession(env, customerId, SESSION_STATES.START, null, null, timestamp);
      return { state: SESSION_STATES.START, replyPreview: 'الفئة لم تعد متاحة. أرسل «ابدأ» للمحاولة من جديد.' };
    }
    await saveSession(env, customerId, SESSION_STATES.CONFIRM, category.id, paymentMethod, timestamp);
    return { state: SESSION_STATES.CONFIRM, replyPreview: confirmationMessage(category, paymentMethod) };
  }

  if (state === SESSION_STATES.CONFIRM) {
    if (!isConfirmCommand(text)) {
      return {
        state,
        replyPreview: 'أرسل «تأكيد» لإصدار الكارت أو «إلغاء» للرجوع إلى البداية.',
      };
    }
    const idempotencyKey = `wa:${customerId}:${session.selected_category_id}:${session.payment_method_claim}:${session.expires_at ?? 'session'}`;
    const reservation = await reserveCard({
      customerId,
      categoryId: session.selected_category_id,
      paymentMethodClaim: session.payment_method_claim,
      idempotencyKey,
    }, env, timestamp);
    if (reservation.kind === 'out_of_stock') {
      await saveSession(env, customerId, SESSION_STATES.START, null, null, timestamp);
      return {
        state: SESSION_STATES.START,
        replyPreview: 'عذرًا، نفدت الكروت المتاحة من هذه الفئة. أرسل «ابدأ» لاختيار فئة أخرى.',
      };
    }
    if (reservation.kind !== 'created' && reservation.kind !== 'existing') {
      await saveSession(env, customerId, SESSION_STATES.START, null, null, timestamp);
      return {
        state: SESSION_STATES.START,
        replyPreview: 'تعذر إتمام الطلب. أرسل «ابدأ» للمحاولة من جديد.',
      };
    }
    const confirmed = await confirmOrder({ orderId: reservation.order.id }, env, timestamp);
    if (confirmed.kind !== 'confirmed' && confirmed.kind !== 'already_issued') {
      await saveSession(env, customerId, SESSION_STATES.START, null, null, timestamp);
      return {
        state: SESSION_STATES.START,
        replyPreview: 'تعذر تأكيد إصدار الكارت. يرجى مراجعة الإدارة.',
      };
    }
    const duplicate = confirmed.kind === 'already_issued';
    return {
      state: SESSION_STATES.COMPLETED,
      orderId: reservation.order.id,
      duplicate,
      replyPreview: orderIssuedMessage(reservation.order.id, duplicate),
    };
  }

  await saveSession(env, customerId, SESSION_STATES.START, null, null, timestamp);
  return { state: SESSION_STATES.START, replyPreview: 'أرسل «ابدأ» لبدء محادثة جديدة.' };
}

async function verifyWebhook(request, env) {
  const config = getRuntimeConfig(env);
  const mode = new URL(request.url).searchParams.get('hub.mode');
  const token = new URL(request.url).searchParams.get('hub.verify_token');
  const challenge = new URL(request.url).searchParams.get('hub.challenge');
  if (mode !== 'subscribe' || !token || !config.secrets.verifyToken || !challenge) {
    return json({ error: 'invalid verification request' }, 400);
  }
  if (!timingSafeEqual(token, config.secrets.verifyToken)) {
    return json({ error: 'verification failed' }, 403);
  }
  return new Response(challenge, { status: 200, headers: { 'content-type': 'text/plain' } });
}

async function processSingleWebhookEvent(event, rawBody, env, timestamp) {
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
    const existing = await env.DB.prepare(
      'SELECT status FROM message_events WHERE provider_event_id = ?',
    ).bind(event.providerEventId).first();
    await env.DB.prepare(
      'UPDATE message_events SET last_seen_at = ?, status = CASE WHEN status = \'FAILED\' THEN \'PROCESSING\' ELSE status END WHERE provider_event_id = ?',
    ).bind(timestamp, event.providerEventId).run();
    if (existing?.status === 'PROCESSED') {
      return { ok: true, duplicate: true, providerEventId: event.providerEventId };
    }
  }

  try {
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

    let conversation = null;
    let delivery = null;
    if (event.deliveryStatus) {
      delivery = await applyDeliveryStatus(event, env, timestamp);
    } else if (event.eventType.startsWith('message.')) {
      conversation = await processConversation(event, env, timestamp);
    }
    await env.DB.prepare(
      "UPDATE message_events SET status = 'PROCESSED', processed_at = ? WHERE provider_event_id = ?",
    ).bind(timestamp, event.providerEventId).run();
    // Phase 2 stores customers/sessions and previews replies only. No card is claimed and no message is sent.
    return { ok: true, recorded: true, providerEventId: event.providerEventId, conversation, delivery };
  } catch (error) {
    await env.DB.prepare(
      "UPDATE message_events SET status = 'FAILED' WHERE provider_event_id = ?",
    ).bind(event.providerEventId).run();
    throw error;
  }
}

async function receiveWebhook(request, env) {
  const config = getRuntimeConfig(env);
  const rawBody = await request.text();
  const signature = request.headers.get('x-hub-signature-256');
  if (!config.allowUnsignedWebhooks) {
    const valid = await verifyMetaSignature(rawBody, signature, config.secrets.appSecret);
    if (!valid) return json({ error: 'invalid signature' }, 401);
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ error: 'invalid json' }, 400);
  }

  const events = await normalizeWebhookEvents(payload);
  const timestamp = now();
  if (events.length === 1) {
    const single = await processSingleWebhookEvent(events[0], rawBody, env, timestamp);
    if (single.duplicate) return json({ ok: true, duplicate: true });
    return json({
      ok: true,
      recorded: true,
      conversation: single.conversation,
      delivery: single.delivery,
    });
  }

  const results = [];
  let processed = 0;
  let duplicates = 0;
  for (const event of events) {
    const outcome = await processSingleWebhookEvent(event, rawBody, env, timestamp);
    if (outcome.duplicate) duplicates += 1;
    else processed += 1;
    results.push(outcome);
  }
  return json({
    ok: true,
    batch: true,
    total: events.length,
    processed,
    duplicates,
    results,
  });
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

async function reserveOrder(request, env) {
  if (!requireAdmin(request, env)) return unauthorized();
  let input;
  try {
    input = await request.json();
  } catch {
    return json({ error: 'invalid json' }, 400);
  }

  const result = await reserveCard(input, env, now());
  if (result.kind === 'invalid') return json({ error: result.error }, 400);
  if (result.kind === 'idempotency_conflict') {
    return json({ error: 'idempotency conflict' }, 409);
  }
  if (result.kind === 'out_of_stock') {
    return json({ error: 'no available card' }, 409);
  }
  return json({
    ok: true,
    duplicate: result.kind === 'existing',
    order: result.order,
  }, result.kind === 'created' ? 201 : 200);
}

async function confirmReservedOrder(request, env) {
  if (!requireAdmin(request, env)) return unauthorized();
  let input;
  try {
    input = await request.json();
  } catch {
    return json({ error: 'invalid json' }, 400);
  }

  const result = await confirmOrder(input, env, now());
  if (result.kind === 'invalid') return json({ error: result.error }, 400);
  if (result.kind === 'not_found') return json({ error: 'order not found' }, 404);
  if (result.kind === 'invalid_transition') {
    return json({ error: 'order cannot be confirmed from its current state' }, 409);
  }
  return json({
    ok: true,
    duplicate: result.kind === 'already_issued',
    order: result.order,
  });
}

async function claimOutbound(request, env) {
  if (!requireAdmin(request, env)) return unauthorized();
  let input;
  try {
    input = await request.json();
  } catch {
    return json({ error: 'invalid json' }, 400);
  }
  const result = await claimOutboundMessage(input, env, now());
  if (result.kind === 'invalid') return json({ error: result.error }, 400);
  if (result.kind === 'not_claimed') return json({ error: 'message is not claimable' }, 409);
  return json({ ok: true, message: result.message });
}

async function recordOutbound(request, env) {
  if (!requireAdmin(request, env)) return unauthorized();
  let input;
  try {
    input = await request.json();
  } catch {
    return json({ error: 'invalid json' }, 400);
  }
  const result = await recordOutboundResult(input, env, now());
  if (result.kind === 'invalid') return json({ error: result.error }, 400);
  if (result.kind === 'lease_lost') return json({ error: 'lease lost or attempt already completed' }, 409);
  return json({ ok: true, status: result.status });
}

async function operationsSummary(request, env) {
  if (!requireAdmin(request, env)) return unauthorized();
  return json(await getOperationsSummary(env, now()));
}

async function operationsMessages(request, env) {
  if (!requireAdmin(request, env)) return unauthorized();
  const params = new URL(request.url).searchParams;
  return json(await listOperationsMessages(env, {
    limit: params.get('limit'),
    status: params.get('status'),
    kind: params.get('kind'),
    deadLetter: params.get('deadLetter'),
  }));
}

async function operationsRetryMessage(request, env) {
  if (!requireAdmin(request, env)) return unauthorized();
  let input;
  try {
    input = await request.json();
  } catch {
    return json({ error: 'invalid json' }, 400);
  }
  const result = await requeueDeadLetterMessage(input, env, now());
  if (result.kind === 'invalid') return json({ error: result.error }, 400);
  if (result.kind === 'not_retryable') {
    return json({ error: 'message is not dead-lettered or cannot be retried' }, 409);
  }
  return json({ ok: true, outboundMessageId: result.outboundMessageId, extraAttempts: result.extraAttempts });
}

async function operationsAttempts(request, env) {
  if (!requireAdmin(request, env)) return unauthorized();
  const params = new URL(request.url).searchParams;
  return json(await listOperationsAttempts(env, {
    limit: params.get('limit'),
    status: params.get('status'),
  }));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (request.method === 'GET' && url.pathname === '/health') {
        return json({ ok: true, service: 'netcards-backend', phase: 'phase-6-operations-dashboard' });
      }
      if (request.method === 'GET' && url.pathname === '/admin/operations') {
        return new Response(operationsDashboardHtml(), {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      if (request.method === 'GET' && url.pathname === '/webhooks/whatsapp') {
        return await verifyWebhook(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/webhooks/whatsapp') {
        return await receiveWebhook(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/api/admin/categories') {
        return await listCategories(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/api/admin/inventory') {
        return await listInventory(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/api/admin/orders/reserve') {
        return await reserveOrder(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/api/admin/orders/confirm') {
        return await confirmReservedOrder(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/api/admin/outbound/claim') {
        return await claimOutbound(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/api/admin/outbound/result') {
        return await recordOutbound(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/api/admin/operations/summary') {
        return await operationsSummary(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/api/admin/operations/messages') {
        return await operationsMessages(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/api/admin/operations/messages/retry') {
        return await operationsRetryMessage(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/api/admin/operations/attempts') {
        return await operationsAttempts(request, env);
      }
      return json({ error: 'not found' }, 404);
    } catch (error) {
      if (error instanceof ConfigurationError) {
        console.error('configuration_error', error.code);
        return json({ error: 'configuration_error' }, 500);
      }
      console.error('request_failed', error instanceof Error ? error.message : 'unknown');
      return json({ error: 'internal server error' }, 500);
    }
  },
};

export {
  listCategories,
  listInventory,
  normalizeWebhookEvent,
  normalizeWebhookEvents,
  processConversation,
  confirmOrder,
  confirmReservedOrder,
  claimOutbound,
  claimOutboundMessage,
  recordOutbound,
  recordOutboundResult,
  operationsSummary,
  operationsMessages,
  operationsRetryMessage,
  operationsAttempts,
  reserveOrder,
  reserveCard,
  sha256Hex,
  verifyMetaSignature,
};
