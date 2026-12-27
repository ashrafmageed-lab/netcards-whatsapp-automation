import { normalizeWebhookEvent, normalizeWebhookEvents } from './whatsapp.js';
import { claimWebhookEvent, commitConversationEvent } from './conversation_transaction.js';
import { applyDeliveryStatus } from './delivery_status.js';
import { sha256Hex, timingSafeEqual, verifyMetaSignature } from './security.js';
import { assertProductionSafeConfig, loadRuntimeConfig } from './runtime_config.js';
import { confirmOrder, reserveCard } from './orders.js';
import { claimOutboundMessage, listDueOutboundTextMessageIds, recordOutboundResult } from './outbound.js';
import { dispatchOutboundMessage } from './outbound_dispatcher.js';
import { createWhatsAppCloudApiClient } from './whatsapp_cloud_api.js';
import { decryptCardPassword } from './card_cipher.js';
import { composeCardDeliveryContent } from './card_delivery.js';
import {
  getOperationsSummary,
  listOperationsAttempts,
  listOperationsMessages,
} from './operations.js';
import { operationsDashboardHtml } from './operations_dashboard.js';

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

async function processSingleWebhookEvent(event, rawBody, env, timestamp) {
  const claim = await claimWebhookEvent(event, rawBody, env, timestamp);
  if (claim.kind === 'payload_conflict') {
    console.warn('webhook_event_id_payload_conflict', event.providerEventId);
    return { error: 'event_id_payload_conflict', httpStatus: 409, providerEventId: event.providerEventId };
  }
  if (claim.kind === 'unavailable') {
    return { error: 'event_state_unavailable', httpStatus: 503, providerEventId: event.providerEventId };
  }
  if (claim.kind === 'duplicate') {
    return { ok: true, duplicate: true, inProgress: claim.inProgress === true, providerEventId: event.providerEventId };
  }
  if (claim.kind === 'quarantined') {
    return {
      ok: true, duplicate: true, quarantined: true, status: claim.status,
      httpStatus: claim.status === 'RECEIVED' ? 202 : 200, providerEventId: event.providerEventId,
    };
  }

  try {
    if (event.eventType === 'message.text' && event.providerUserId) {
      const committed = await commitConversationEvent(event, env, timestamp, claim.token);
      if (committed.kind === 'lease_lost') {
        return { ok: true, duplicate: true, inProgress: true, providerEventId: event.providerEventId };
      }
      if (committed.kind === 'retry_later') {
        return { error: 'conversation_processing_deferred', httpStatus: 503, providerEventId: event.providerEventId };
      }
      return {
        ok: true, recorded: true, providerEventId: event.providerEventId,
        conversation: committed.conversation, delivery: null,
      };
    }

    await env.DB.prepare(`
      INSERT INTO audit_logs(actor_type, actor_id, action, entity_type, entity_id, details_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
      'WHATSAPP', event.providerUserId, 'WEBHOOK_RECEIVED', 'MESSAGE_EVENT',
      event.providerEventId, JSON.stringify({ eventType: event.eventType }), timestamp,
    ).run();

    let delivery = null;
    if (event.deliveryStatus) {
      delivery = await applyDeliveryStatus(event, env, timestamp);
      if (delivery.kind === 'not_found') {
        // Do not mark an unmatched provider status as processed; retain it in quarantine for investigation.
        throw new Error('delivery_status_target_not_found');
      }
    }

    const completed = await env.DB.prepare(`
      UPDATE message_events
      SET status = 'PROCESSED', processed_at = ?,
          processing_token = NULL, processing_lease_expires_at = NULL
      WHERE provider_event_id = ? AND status = 'PROCESSING' AND processing_token = ?
    `).bind(timestamp, event.providerEventId, claim.token).run();
    if (Number(completed?.meta?.changes ?? 0) !== 1) {
      return { ok: true, duplicate: true, inProgress: true, providerEventId: event.providerEventId };
    }
    return { ok: true, recorded: true, providerEventId: event.providerEventId, conversation: null, delivery };
  } catch (error) {
    await env.DB.prepare(`
      UPDATE message_events
      SET status = 'FAILED', processing_token = NULL, processing_lease_expires_at = NULL
      WHERE provider_event_id = ? AND status = 'PROCESSING' AND processing_token = ?
    `).bind(event.providerEventId, claim.token).run();
    throw error;
  }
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

  const events = await normalizeWebhookEvents(payload);
  const timestamp = now();
  const results = [];
  for (const event of events) {
    const outcome = await processSingleWebhookEvent(event, rawBody, env, timestamp);
    if (outcome.httpStatus === 409 || outcome.httpStatus === 503) {
      return json({ error: outcome.error, providerEventId: outcome.providerEventId }, outcome.httpStatus);
    }
    results.push(outcome);
  }

  if (results.length === 1) {
    const single = results[0];
    if (single.duplicate) {
      return json({
        ok: true,
        duplicate: true,
        inProgress: single.inProgress === true,
        quarantined: single.quarantined === true,
        status: single.status,
      }, single.httpStatus ?? 200);
    }
    return json({
      ok: true,
      recorded: true,
      conversation: single.conversation ?? null,
      delivery: single.delivery ?? null,
    });
  }

  return json({
    ok: true,
    batch: true,
    total: results.length,
    processed: results.filter((item) => item.recorded === true).length,
    duplicates: results.filter((item) => item.duplicate === true).length,
    quarantined: results.filter((item) => item.quarantined === true).length,
    results,
  }, results.some((item) => item.httpStatus === 202) ? 202 : 200);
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

async function operationsAttempts(request, env) {
  if (!requireAdmin(request, env)) return unauthorized();
  const params = new URL(request.url).searchParams;
  return json(await listOperationsAttempts(env, {
    limit: params.get('limit'),
    status: params.get('status'),
  }));
}

async function operationsWebhookEvents(request, env) {
  if (!requireAdmin(request, env)) return unauthorized();
  const params = new URL(request.url).searchParams;
  const requestedLimit = params.get('limit') === null ? 50 : Number(params.get('limit'));
  if (!Number.isInteger(requestedLimit) || requestedLimit < 1) {
    return json({ error: 'invalid_limit' }, 400);
  }
  const limit = Math.min(requestedLimit, 100);
  const requestedStatus = params.get('status')?.trim().toUpperCase() ?? '';
  const allowedStatuses = new Set(['RECEIVED', 'PROCESSING', 'PROCESSED', 'FAILED']);
  if (requestedStatus && !allowedStatuses.has(requestedStatus)) {
    return json({ error: 'invalid_status' }, 400);
  }

  const where = requestedStatus ? 'WHERE status = ?' : '';
  const bindings = requestedStatus ? [requestedStatus, limit] : [limit];
  const result = await env.DB.prepare(`
    SELECT provider_event_id, payload_hash, event_type, status,
      first_seen_at, last_seen_at, processed_at, processing_attempts,
      processing_lease_expires_at, conversation_required, conversation_committed
    FROM message_events
    ${where}
    ORDER BY first_seen_at DESC, provider_event_id ASC
    LIMIT ?
  `).bind(...bindings).all();

  // Deliberately omit payload_json and all raw customer message content.
  return json({ events: result.results ?? [], limit });
}



async function recoverFailedConversationEvent(request, env) {
  if (!requireAdmin(request, env)) return unauthorized();

  let input;
  try {
    input = await request.json();
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }
  const providerEventId = typeof input?.providerEventId === 'string'
    ? input.providerEventId.trim()
    : '';
  if (!providerEventId || providerEventId.length > 512) {
    return json({ error: 'invalid_provider_event_id' }, 400);
  }

  const stored = await env.DB.prepare(`
    SELECT provider_event_id, payload_hash, event_type, payload_json, status,
      conversation_required, conversation_committed, processing_attempts
    FROM message_events WHERE provider_event_id = ?
  `).bind(providerEventId).first();
  if (!stored) return json({ error: 'event_not_found' }, 404);
  if (stored.status !== 'FAILED' || stored.event_type !== 'message.text'
      || Number(stored.conversation_required) !== 1
      || Number(stored.conversation_committed) !== 0) {
    return json({ error: 'event_not_safely_recoverable' }, 409);
  }
  if (Number(stored.processing_attempts) >= 5) {
    return json({ error: 'recovery_attempt_limit_reached' }, 409);
  }

  let payload;
  try {
    payload = JSON.parse(stored.payload_json);
  } catch {
    return json({ error: 'stored_event_payload_invalid' }, 409);
  }
  const events = await normalizeWebhookEvents(payload);
  const event = events.find((candidate) => candidate.providerEventId === providerEventId);
  if (!event || event.eventType !== 'message.text' || !event.providerUserId
      || event.payloadHash !== stored.payload_hash) {
    return json({ error: 'conversation_event_identity_mismatch' }, 409);
  }

  const timestamp = now();
  const token = `admin_recovery_${crypto.randomUUID()}`;
  const leaseExpiresAt = new Date(Date.parse(timestamp) + 60_000).toISOString();
  const claimed = await env.DB.prepare(`
    UPDATE message_events
    SET status = 'PROCESSING', processing_token = ?,
        processing_lease_expires_at = ?, processing_attempts = processing_attempts + 1,
        last_seen_at = ?
    WHERE provider_event_id = ? AND status = 'FAILED'
      AND event_type = 'message.text' AND conversation_required = 1
      AND conversation_committed = 0 AND processing_attempts < 5
      AND NOT EXISTS (
        SELECT 1 FROM orders
        WHERE idempotency_key = 'wa-event:' || message_events.provider_event_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM outbound_messages
        WHERE source_event_id = message_events.provider_event_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM audit_logs
        WHERE action = 'WEBHOOK_RECEIVED'
          AND entity_id = message_events.provider_event_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM message_events later_event
        JOIN customers c ON c.provider_user_id = ?
        WHERE later_event.conversation_customer_id = c.id
          AND later_event.conversation_required = 1
          AND later_event.status = 'PROCESSED'
          AND later_event.id > message_events.id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM conversation_sessions s
        JOIN customers c ON c.id = s.customer_id
        WHERE c.provider_user_id = ?
          AND (
            s.last_event_id IS NULL
            OR NOT EXISTS (
              SELECT 1 FROM message_events previous_event
              WHERE previous_event.provider_event_id = s.last_event_id
                AND previous_event.id < message_events.id
            )
          )
      )
  `).bind(token, leaseExpiresAt, timestamp, providerEventId, event.providerUserId, event.providerUserId).run();

  if (Number(claimed?.meta?.changes ?? 0) !== 1) {
    return json({ error: 'event_recovery_preconditions_failed' }, 409);
  }

  try {
    const recovered = await commitConversationEvent(event, env, timestamp, token);
    if (recovered.kind === 'committed') {
      return json({
        ok: true, recovered: true, providerEventId,
        conversation: recovered.conversation,
        cardIssued: recovered.conversation?.issuance === 'issued',
        resent: false,
      });
    }
    if (recovered.kind === 'lease_lost') {
      return json({ error: 'recovery_lease_lost' }, 409);
    }
    await env.DB.prepare(`
      UPDATE message_events
      SET status = 'FAILED', processing_token = NULL, processing_lease_expires_at = NULL
      WHERE provider_event_id = ? AND status = 'PROCESSING' AND processing_token = ?
    `).bind(providerEventId, token).run();
    return json({ error: 'conversation_recovery_deferred' }, 503);
  } catch {
    await env.DB.prepare(`
      UPDATE message_events
      SET status = 'FAILED', processing_token = NULL, processing_lease_expires_at = NULL
      WHERE provider_event_id = ? AND status = 'PROCESSING' AND processing_token = ?
    `).bind(providerEventId, token).run();
    return json({ error: 'conversation_recovery_failed' }, 503);
  }
}

async function reconcileQuarantinedDeliveryStatus(request, env) {
  if (!requireAdmin(request, env)) return unauthorized();

  let input;
  try {
    input = await request.json();
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }
  const providerEventId = typeof input?.providerEventId === 'string'
    ? input.providerEventId.trim()
    : '';
  if (!providerEventId || providerEventId.length > 512) {
    return json({ error: 'invalid_provider_event_id' }, 400);
  }

  const stored = await env.DB.prepare(`
    SELECT provider_event_id, event_type, status, payload_json
    FROM message_events
    WHERE provider_event_id = ?
  `).bind(providerEventId).first();
  if (!stored) return json({ error: 'event_not_found' }, 404);
  if (stored.status !== 'FAILED' || !String(stored.event_type).startsWith('status.')) {
    return json({ error: 'event_not_reconcilable' }, 409);
  }

  let payload;
  try {
    payload = JSON.parse(stored.payload_json);
  } catch {
    return json({ error: 'stored_event_payload_invalid' }, 409);
  }
  const events = await normalizeWebhookEvents(payload);
  const event = events.find((candidate) => candidate.providerEventId === providerEventId);
  const delivery = event?.deliveryStatus;
  if (!delivery || event.eventType !== stored.event_type) {
    return json({ error: 'delivery_status_event_mismatch' }, 409);
  }

  const outbound = await env.DB.prepare(`
    SELECT id FROM outbound_messages WHERE provider_message_id = ?
  `).bind(delivery.providerMessageId).first();
  if (!outbound) return json({ error: 'outbound_message_not_found' }, 409);

  const timestamp = now();
  const lastError = delivery.status === 'FAILED'
    ? [delivery.errorCode, delivery.errorMessage].filter(Boolean).join(': ').slice(0, 1000) || 'provider_delivery_failed'
    : null;

  // One D1 batch fences concurrent reconciliation and never sends outbound messages.
  const results = await env.DB.batch([
    env.DB.prepare(`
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
        AND EXISTS (SELECT 1 FROM message_events WHERE provider_event_id = ? AND status = 'FAILED')
    `).bind(
      delivery.status, delivery.status, delivery.status, delivery.status,
      delivery.status, lastError, timestamp, delivery.providerMessageId, providerEventId,
    ),
    env.DB.prepare(`
      UPDATE message_events
      SET status = 'PROCESSED', processed_at = ?,
          processing_token = NULL, processing_lease_expires_at = NULL
      WHERE provider_event_id = ? AND status = 'FAILED'
        AND EXISTS (SELECT 1 FROM outbound_messages WHERE provider_message_id = ?)
    `).bind(timestamp, providerEventId, delivery.providerMessageId),
    env.DB.prepare(`
      INSERT INTO audit_logs(actor_type, actor_id, action, entity_type, entity_id, details_json, created_at)
      SELECT 'ADMIN', NULL, 'WEBHOOK_DELIVERY_STATUS_RECONCILED', 'MESSAGE_EVENT', ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM message_events WHERE provider_event_id = ? AND status = 'PROCESSED')
        AND NOT EXISTS (
          SELECT 1 FROM audit_logs
          WHERE action = 'WEBHOOK_DELIVERY_STATUS_RECONCILED' AND entity_id = ?
        )
    `).bind(
      providerEventId,
      JSON.stringify({ providerMessageId: delivery.providerMessageId, status: delivery.status }),
      timestamp, providerEventId, providerEventId,
    ),
  ]);

  if (Number(results?.[1]?.meta?.changes ?? 0) !== 1) {
    return json({ error: 'event_already_reconciled' }, 409);
  }
  return json({
    ok: true, reconciled: true, providerEventId,
    providerMessageId: delivery.providerMessageId, status: delivery.status, resent: false,
  });
}

const SCHEDULED_DISPATCH_LIMIT = 10;

function hasActiveCardEncryptionKey(env) {
  const activeKeyId = env.CARD_ENCRYPTION_KEY_ID || 'k1';
  if (typeof env.CARD_ENCRYPTION_KEY === 'string' && env.CARD_ENCRYPTION_KEY.trim() !== '') {
    return true;
  }
  if (typeof env.CARD_ENCRYPTION_KEYS !== 'string' || env.CARD_ENCRYPTION_KEYS.trim() === '') {
    return false;
  }
  try {
    const keys = JSON.parse(env.CARD_ENCRYPTION_KEYS);
    return typeof keys?.[activeKeyId] === 'string' && keys[activeKeyId].trim() !== '';
  } catch {
    return false;
  }
}

async function runScheduledOutbound(env, timestamp) {
  if (env.OUTBOUND_DISPATCH_ENABLED !== 'true') {
    return { kind: 'disabled', reason: 'outbound_dispatch_disabled' };
  }
  const runtimeConfig = loadRuntimeConfig(env);
  assertProductionSafeConfig(runtimeConfig);
  if (!runtimeConfig.sendEnabled) {
    return { kind: 'disabled', reason: 'whatsapp_send_disabled' };
  }

  const client = createWhatsAppCloudApiClient(env);
  const includeCardMessages = hasActiveCardEncryptionKey(env);
  const messageIds = await listDueOutboundTextMessageIds(
    env,
    timestamp,
    SCHEDULED_DISPATCH_LIMIT,
    includeCardMessages,
  );
  const summary = { kind: 'completed', selected: messageIds.length, sent: 0, failed: 0, unknown: 0, skipped: 0 };

  for (const outboundMessageId of messageIds) {
    try {
      const result = await dispatchOutboundMessage({
        input: { outboundMessageId },
        env,
        client,
        timestamp,
        composeContent: ({ message }) => {
          if (message.order_id) {
            return composeCardDeliveryContent({ message, env, decryptCardPassword });
          }
          return { body: message.body };
        },
      });
      if (result.kind === 'sent') summary.sent += 1;
      else if (result.kind === 'failed') summary.failed += 1;
      else if (result.kind === 'unknown') summary.unknown += 1;
      else summary.skipped += 1;
    } catch (error) {
      // Do not include customer/card data or provider payloads in runtime logs.
      console.error('scheduled_outbound_item_failed', error instanceof Error ? error.message : 'unknown');
      summary.failed += 1;
    }
  }
  return summary;
}

export default {
  async scheduled(controller, env, ctx) {
    const scheduledTime = Number(controller?.scheduledTime);
    const timestamp = new Date(Number.isFinite(scheduledTime) ? scheduledTime : Date.now()).toISOString();
    const work = runScheduledOutbound(env, timestamp);
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(work);
      return;
    }
    return work;
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      const runtimeConfig = loadRuntimeConfig(env);
      assertProductionSafeConfig(runtimeConfig);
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
        return verifyWebhook(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/webhooks/whatsapp') {
        return await receiveWebhook(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/api/admin/categories') {
        return listCategories(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/api/admin/inventory') {
        return listInventory(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/api/admin/orders/reserve') {
        return reserveOrder(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/api/admin/orders/confirm') {
        return confirmReservedOrder(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/api/admin/outbound/claim') {
        return claimOutbound(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/api/admin/outbound/result') {
        return recordOutbound(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/api/admin/operations/summary') {
        return operationsSummary(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/api/admin/operations/messages') {
        return operationsMessages(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/api/admin/operations/attempts') {
        return operationsAttempts(request, env);
      }
      if (request.method === 'GET' && url.pathname === '/api/admin/webhooks/events') {
        return operationsWebhookEvents(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/api/admin/webhooks/events/recover-conversation') {
        return recoverFailedConversationEvent(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/api/admin/webhooks/delivery-status/reconcile') {
        return reconcileQuarantinedDeliveryStatus(request, env);
      }
      return json({ error: 'not found' }, 404);
    } catch (error) {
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
  confirmOrder,
  confirmReservedOrder,
  claimOutbound,
  claimOutboundMessage,
  recordOutbound,
  recordOutboundResult,
  operationsSummary,
  operationsMessages,
  operationsAttempts,
  operationsWebhookEvents,
  reserveOrder,
  reserveCard,
  sha256Hex,
  verifyMetaSignature,
};
