import { enqueueOutboundMessages } from './outbound.js';

const VALID_PAYMENT_METHODS = new Set([
  'CASH',
  'BANK_TRANSFER',
  'VODAFONE_CASH',
  'INSTAPAY',
  'OTHER',
]);

export function validateReservationInput(input) {
  const required = ['customerId', 'categoryId', 'paymentMethodClaim', 'idempotencyKey'];
  for (const field of required) {
    if (typeof input?.[field] !== 'string' || input[field].trim() === '') {
      return { ok: false, error: `invalid_${field}` };
    }
  }
  if (!VALID_PAYMENT_METHODS.has(input.paymentMethodClaim)) {
    return { ok: false, error: 'invalid_payment_method_claim' };
  }
  if (input.idempotencyKey.length > 200) {
    return { ok: false, error: 'idempotency_key_too_long' };
  }
  return { ok: true };
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function isIdempotencyConstraintError(error) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /unique constraint failed.*orders\.idempotency_key/i.test(message)
    || /constraint.*idempotency_key/i.test(message);
}

async function resolveExistingByIdempotencyKey(input, env) {
  const existing = await env.DB.prepare(`
    SELECT id, customer_id, category_id, card_id, payment_method_claim, status, created_at
    FROM orders WHERE idempotency_key = ?
  `).bind(input.idempotencyKey).first();
  if (!existing) return null;
  const sameRequest = existing.customer_id === input.customerId
    && existing.category_id === input.categoryId
    && existing.payment_method_claim === input.paymentMethodClaim;
  if (!sameRequest) return { kind: 'idempotency_conflict', order: existing };
  return { kind: 'existing', order: existing };
}

export async function reserveCard(input, env, timestamp = new Date().toISOString()) {
  const validation = validateReservationInput(input);
  if (!validation.ok) return { kind: 'invalid', error: validation.error };

  const preExisting = await resolveExistingByIdempotencyKey(input, env);
  if (preExisting) return preExisting;

  const orderId = newId('order');
  const updateCard = env.DB.prepare(`
    UPDATE cards
    SET status = 'RESERVED', order_id = ?, updated_at = ?
    WHERE id = (
      SELECT id FROM cards
      WHERE category_id = ? AND status = 'AVAILABLE'
      ORDER BY created_at ASC, id ASC
      LIMIT 1
    )
    AND status = 'AVAILABLE'
  `).bind(orderId, timestamp, input.categoryId);

  const createOrder = env.DB.prepare(`
    INSERT INTO orders(
      id, customer_id, category_id, card_id, payment_method_claim,
      status, idempotency_key, created_at, updated_at
    )
    SELECT ?, ?, ?, id, ?, 'CREATED', ?, ?, ?
    FROM cards
    WHERE order_id = ? AND status = 'RESERVED'
    LIMIT 1
  `).bind(
    orderId,
    input.customerId,
    input.categoryId,
    input.paymentMethodClaim,
    input.idempotencyKey,
    timestamp,
    timestamp,
    orderId,
  );

  const auditReserve = env.DB.prepare(`
    INSERT INTO audit_logs(actor_type, actor_id, action, entity_type, entity_id, details_json, created_at)
    SELECT 'ADMIN', 'order-reservation', 'ORDER_RESERVED', 'ORDER', id,
      json_object(
        'cardId', card_id,
        'categoryId', category_id,
        'paymentMethodClaim', payment_method_claim,
        'status', status
      ), ?
    FROM orders WHERE id = ? AND status = 'CREATED'
  `).bind(timestamp, orderId);

  let batchResults;
  try {
    batchResults = await env.DB.batch([updateCard, createOrder, auditReserve]);
  } catch (error) {
    if (isIdempotencyConstraintError(error)) {
      const raced = await resolveExistingByIdempotencyKey(input, env);
      if (raced) return raced;
    }
    throw error;
  }

  const claimed = Number(batchResults?.[0]?.meta?.changes ?? 0);
  const created = Number(batchResults?.[1]?.meta?.changes ?? 0);
  if (claimed !== 1 || created !== 1) {
    return { kind: 'out_of_stock' };
  }

  const order = await env.DB.prepare(`
    SELECT id, customer_id, category_id, card_id, payment_method_claim, status, created_at
    FROM orders WHERE id = ?
  `).bind(orderId).first();
  if (!order) throw new Error('reservation_order_not_found_after_commit');
  return { kind: 'created', order };
}

export function validateConfirmationInput(input) {
  if (typeof input?.orderId !== 'string' || input.orderId.trim() === '') {
    return { ok: false, error: 'invalid_order_id' };
  }
  return { ok: true };
}

export async function confirmOrder(input, env, timestamp = new Date().toISOString()) {
  const validation = validateConfirmationInput(input);
  if (!validation.ok) return { kind: 'invalid', error: validation.error };

  const existing = await env.DB.prepare(`
    SELECT id, customer_id, category_id, card_id, payment_method_claim, status, created_at, updated_at
    FROM orders WHERE id = ?
  `).bind(input.orderId).first();
  if (!existing) return { kind: 'not_found' };
  if (existing.status === 'ISSUED') {
    await enqueueOutboundMessages(input.orderId, env, timestamp);
    return { kind: 'already_issued', order: existing };
  }
  if (existing.status !== 'CREATED') return { kind: 'invalid_transition', order: existing };

  const issueCard = env.DB.prepare(`
    UPDATE cards
    SET status = 'ISSUED', issued_at = ?, updated_at = ?
    WHERE id = (
      SELECT card_id FROM orders
      WHERE id = ? AND status = 'CREATED'
    )
    AND status = 'RESERVED'
    AND order_id = ?
  `).bind(timestamp, timestamp, input.orderId, input.orderId);

  const issueOrder = env.DB.prepare(`
    UPDATE orders
    SET status = 'ISSUED', updated_at = ?
    WHERE id = ? AND status = 'CREATED'
      AND card_id = (
        SELECT id FROM cards WHERE order_id = ? AND status = 'ISSUED'
      )
  `).bind(timestamp, input.orderId, input.orderId);

  const audit = env.DB.prepare(`
    INSERT INTO audit_logs(actor_type, actor_id, action, entity_type, entity_id, details_json, created_at)
    SELECT 'ADMIN', 'order-confirmation', 'ORDER_ISSUED', 'ORDER', id,
      json_object('cardId', card_id, 'status', status), ?
    FROM orders WHERE id = ? AND status = 'ISSUED'
  `).bind(timestamp, input.orderId);

  const completeSession = env.DB.prepare(`
    UPDATE conversation_sessions
    SET state = 'COMPLETED', updated_at = ?
    WHERE customer_id = (
      SELECT customer_id FROM orders WHERE id = ? AND status = 'ISSUED'
    )
    AND state = 'CONFIRM'
  `).bind(timestamp, input.orderId);

  const queueText = env.DB.prepare(`
    INSERT OR IGNORE INTO outbound_messages(
      id, order_id, recipient_provider_user_id, kind, status, attempts, created_at, updated_at
    )
    SELECT ?, o.id, c.provider_user_id, 'CUSTOMER_TEXT', 'PENDING', 0, ?, ?
    FROM orders o JOIN customers c ON c.id = o.customer_id
    WHERE o.id = ? AND o.status = 'ISSUED'
  `).bind(newId('outbound'), timestamp, timestamp, input.orderId);

  const queueImage = env.DB.prepare(`
    INSERT OR IGNORE INTO outbound_messages(
      id, order_id, recipient_provider_user_id, kind, status, attempts, created_at, updated_at
    )
    SELECT ?, o.id, c.provider_user_id, 'CUSTOMER_IMAGE', 'PENDING', 0, ?, ?
    FROM orders o JOIN customers c ON c.id = o.customer_id
    WHERE o.id = ? AND o.status = 'ISSUED'
  `).bind(newId('outbound'), timestamp, timestamp, input.orderId);

  const batchStatements = [
    issueCard,
    issueOrder,
    audit,
    completeSession,
    queueText,
    queueImage,
  ];
  const adminWaId = typeof env?.ADMIN_WA_ID === 'string' && env.ADMIN_WA_ID.trim() !== ''
    ? env.ADMIN_WA_ID.trim()
    : null;
  if (adminWaId) {
    batchStatements.push(env.DB.prepare(`
      INSERT OR IGNORE INTO outbound_messages(
        id, order_id, recipient_provider_user_id, kind, status, attempts, created_at, updated_at
      )
      SELECT ?, o.id, ?, 'ADMIN_NOTIFICATION', 'PENDING', 0, ?, ?
      FROM orders o
      WHERE o.id = ? AND o.status = 'ISSUED'
    `).bind(newId('outbound'), adminWaId, timestamp, timestamp, input.orderId));
  }

  const batchResults = await env.DB.batch(batchStatements);
  const cardChanged = Number(batchResults?.[0]?.meta?.changes ?? 0);
  const orderChanged = Number(batchResults?.[1]?.meta?.changes ?? 0);
  if (cardChanged !== 1 || orderChanged !== 1) {
    return { kind: 'invalid_transition', order: existing };
  }

  const order = await env.DB.prepare(`
    SELECT id, customer_id, category_id, card_id, payment_method_claim, status, created_at, updated_at
    FROM orders WHERE id = ?
  `).bind(input.orderId).first();
  if (!order) throw new Error('issued_order_not_found_after_commit');
  return { kind: 'confirmed', order };
}
