const VALID_PAYMENT_METHODS = new Set([
  'CASH',
  'BANK_TRANSFER',
  'VODAFONE_CASH',
  'INSTAPAY',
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

export async function reserveCard(input, env, timestamp = new Date().toISOString()) {
  const validation = validateReservationInput(input);
  if (!validation.ok) return { kind: 'invalid', error: validation.error };

  const existing = await env.DB.prepare(`
    SELECT id, customer_id, category_id, card_id, payment_method_claim, status, created_at
    FROM orders WHERE idempotency_key = ?
  `).bind(input.idempotencyKey).first();
  if (existing) {
    const sameRequest = existing.customer_id === input.customerId
      && existing.category_id === input.categoryId
      && existing.payment_method_claim === input.paymentMethodClaim;
    if (!sameRequest) return { kind: 'idempotency_conflict', order: existing };
    return { kind: 'existing', order: existing };
  }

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

  const batchResults = await env.DB.batch([updateCard, createOrder]);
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
