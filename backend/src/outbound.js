const OUTBOUND_KINDS = new Set(['CUSTOMER_TEXT', 'CUSTOMER_IMAGE']);
const RESULT_STATUSES = new Set(['SENT', 'FAILED', 'UNKNOWN']);
const LEASE_MS = 5 * 60 * 1000;
const BASE_RETRY_DELAY_MS = 30 * 1000;
const MAX_RETRY_DELAY_MS = 30 * 60 * 1000;

function computeRetryDelayMs(attemptNo) {
  const normalized = Number.isInteger(attemptNo) && attemptNo > 0 ? attemptNo : 1;
  return Math.min(BASE_RETRY_DELAY_MS * (2 ** (normalized - 1)), MAX_RETRY_DELAY_MS);
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

export function validateOutboundMessageInput(input) {
  if (typeof input?.outboundMessageId !== 'string' || input.outboundMessageId.trim() === '') {
    return { ok: false, error: 'invalid_outbound_message_id' };
  }
  return { ok: true };
}

export function validateOutboundResultInput(input) {
  if (typeof input?.outboundMessageId !== 'string' || input.outboundMessageId.trim() === '') {
    return { ok: false, error: 'invalid_outbound_message_id' };
  }
  if (typeof input?.leaseToken !== 'string' || input.leaseToken.trim() === '') {
    return { ok: false, error: 'invalid_lease_token' };
  }
  if (!RESULT_STATUSES.has(input.status)) {
    return { ok: false, error: 'invalid_result_status' };
  }
  if (input.retryable !== undefined && typeof input.retryable !== 'boolean') {
    return { ok: false, error: 'invalid_retryable_flag' };
  }
  if (input.status === 'SENT' && (typeof input.providerMessageId !== 'string' || input.providerMessageId.trim() === '')) {
    return { ok: false, error: 'provider_message_id_required' };
  }
  return { ok: true };
}

export async function enqueueOutboundMessages(orderId, env, timestamp = new Date().toISOString()) {
  const textId = newId('outbound');
  const imageId = newId('outbound');
  const common = [timestamp, timestamp, orderId];
  const text = env.DB.prepare(`
    INSERT OR IGNORE INTO outbound_messages(
      id, order_id, recipient_provider_user_id, kind, status, attempts, created_at, updated_at
    )
    SELECT ?, o.id, c.provider_user_id, 'CUSTOMER_TEXT', 'PENDING', 0, ?, ?
    FROM orders o JOIN customers c ON c.id = o.customer_id
    WHERE o.id = ? AND o.status = 'ISSUED'
  `).bind(textId, ...common);
  const image = env.DB.prepare(`
    INSERT OR IGNORE INTO outbound_messages(
      id, order_id, recipient_provider_user_id, kind, status, attempts, created_at, updated_at
    )
    SELECT ?, o.id, c.provider_user_id, 'CUSTOMER_IMAGE', 'PENDING', 0, ?, ?
    FROM orders o JOIN customers c ON c.id = o.customer_id
    WHERE o.id = ? AND o.status = 'ISSUED'
  `).bind(imageId, ...common);
  const results = await env.DB.batch([text, image]);
  const queued = Number(results?.[0]?.meta?.changes ?? 0) + Number(results?.[1]?.meta?.changes ?? 0);
  if (queued === 0) {
    const existing = await env.DB.prepare(
      'SELECT COUNT(*) AS count FROM outbound_messages WHERE order_id = ?',
    ).bind(orderId).first();
    if (Number(existing?.count ?? 0) < 2) throw new Error('outbound_enqueue_failed');
  }
  return { queued: Math.min(queued, 2) };
}

export async function listDueOutboundTextMessageIds(
  env,
  timestamp = new Date().toISOString(),
  limit = 10,
  includeCardMessages = false,
) {
  const timestampMs = Date.parse(timestamp);
  if (!Number.isFinite(timestampMs)) throw new Error('outbound_dispatch_timestamp_invalid');
  const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 50)) : 10;
  const serviceWindowStart = new Date(timestampMs - 24 * 60 * 60 * 1000).toISOString();
  const result = await env.DB.prepare(`
    SELECT m.id
    FROM outbound_messages m
    JOIN customers c ON c.provider_user_id = m.recipient_provider_user_id
    WHERE m.kind = 'CUSTOMER_TEXT'
      AND (m.order_id IS NOT NULL OR m.body IS NOT NULL)
      AND (m.order_id IS NULL OR ? = 1)
      AND c.last_seen_at IS NOT NULL AND c.last_seen_at >= ?
      AND m.delivery_uncertain = 0
      AND m.dead_lettered_at IS NULL
      AND m.attempts < m.max_attempts
      AND (m.status = 'PENDING' OR (m.status = 'FAILED' AND m.retryable = 1))
      AND (m.next_attempt_at IS NULL OR m.next_attempt_at <= ?)
      AND (m.lease_expires_at IS NULL OR m.lease_expires_at <= ?)
      AND (
        m.order_id IS NOT NULL
        OR NOT EXISTS (
          SELECT 1
          FROM orders linked_order
          JOIN message_events linked_event
            ON linked_order.idempotency_key = 'wa-event:' || linked_event.provider_event_id
          WHERE linked_event.provider_event_id = m.source_event_id
        )
        OR EXISTS (
          SELECT 1
          FROM orders linked_order
          JOIN message_events linked_event
            ON linked_order.idempotency_key = 'wa-event:' || linked_event.provider_event_id
          JOIN outbound_messages card_text
            ON card_text.order_id = linked_order.id
            AND card_text.kind = 'CUSTOMER_TEXT'
          WHERE linked_event.provider_event_id = m.source_event_id
            AND linked_order.status = 'ISSUED'
            AND card_text.status IN ('SENT', 'DELIVERED', 'READ')
        )
      )
    ORDER BY m.created_at ASC,
      CASE WHEN m.order_id IS NOT NULL THEN 0 ELSE 1 END ASC,
      m.id ASC
    LIMIT ?
  `).bind(
    includeCardMessages ? 1 : 0,
    serviceWindowStart,
    timestamp,
    timestamp,
    boundedLimit,
  ).all();
  return (result?.results ?? []).map((row) => row.id);
}

export async function claimOutboundMessage(input, env, timestamp = new Date().toISOString()) {
  const validation = validateOutboundMessageInput(input);
  if (!validation.ok) return { kind: 'invalid', error: validation.error };
  const leaseToken = newId('lease');
  const leaseExpiresAt = new Date(Date.parse(timestamp) + LEASE_MS).toISOString();

  const expirePreviousAttempt = env.DB.prepare(`
    UPDATE outbound_attempts
    SET status = 'FAILED', delivery_uncertain = 1, retryable = 0, error_code = 'LEASE_EXPIRED',
        error_message = 'worker lease expired before completion', completed_at = ?
    WHERE outbound_message_id = ? AND status = 'CLAIMED'
      AND EXISTS (
        SELECT 1 FROM outbound_messages
        WHERE id = outbound_attempts.outbound_message_id
          AND status = 'PENDING' AND lease_expires_at <= ?
      )
  `).bind(timestamp, input.outboundMessageId, timestamp);

  const quarantineExpired = env.DB.prepare(`
    UPDATE outbound_messages
    SET status = 'FAILED',
        delivery_uncertain = 1,
        retryable = 0,
        last_error = 'delivery_outcome_unknown_after_lease_expiry',
        lease_token = NULL,
        lease_expires_at = NULL,
        updated_at = ?
    WHERE id = ? AND status = 'PENDING'
      AND lease_token IS NOT NULL AND lease_expires_at <= ?
      AND EXISTS (
        SELECT 1 FROM outbound_attempts
        WHERE outbound_message_id = outbound_messages.id
          AND lease_token = outbound_messages.lease_token
          AND status = 'FAILED' AND delivery_uncertain = 1
          AND error_code = 'LEASE_EXPIRED'
      )
  `).bind(timestamp, input.outboundMessageId, timestamp);

  const claim = env.DB.prepare(`
    UPDATE outbound_messages
    SET status = 'PENDING',
        attempts = attempts + 1,
        last_attempt_at = ?,
        lease_token = ?,
        lease_expires_at = ?,
        updated_at = ?
    WHERE id = ? AND delivery_uncertain = 0
      AND dead_lettered_at IS NULL
      AND attempts < max_attempts
      AND (status = 'PENDING' OR (status = 'FAILED' AND retryable = 1))
      AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
      AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
  `).bind(
    timestamp,
    leaseToken,
    leaseExpiresAt,
    timestamp,
    input.outboundMessageId,
    timestamp,
    timestamp,
  );
  const attempt = env.DB.prepare(`
    INSERT INTO outbound_attempts(id, outbound_message_id, attempt_no, lease_token, status, created_at)
    SELECT ?, id, attempts, ?, 'CLAIMED', ?
    FROM outbound_messages
    WHERE id = ? AND status = 'PENDING' AND lease_token = ?
  `).bind(
    newId('attempt'),
    leaseToken,
    timestamp,
    input.outboundMessageId,
    leaseToken,
  );
  const results = await env.DB.batch([expirePreviousAttempt, quarantineExpired, claim, attempt]);
  if (Number(results?.[2]?.meta?.changes ?? 0) !== 1 || Number(results?.[3]?.meta?.changes ?? 0) !== 1) {
    return { kind: 'not_claimed' };
  }

  const message = await env.DB.prepare(`
    SELECT id, order_id, recipient_provider_user_id, kind, body, source_event_id, status, attempts, max_attempts, delivery_uncertain, retryable, next_attempt_at, dead_lettered_at, lease_token, lease_expires_at
    FROM outbound_messages WHERE id = ?
  `).bind(input.outboundMessageId).first();
  return { kind: 'claimed', message };
}

export async function recordOutboundResult(input, env, timestamp = new Date().toISOString()) {
  const validation = validateOutboundResultInput(input);
  if (!validation.ok) return { kind: 'invalid', error: validation.error };

  const storedStatus = input.status === 'UNKNOWN' ? 'FAILED' : input.status;
  const deliveryUncertain = input.status === 'UNKNOWN' ? 1 : 0;
  const requestedRetryable = input.status === 'FAILED' && input.retryable === true;
  const errorMessage = input.status !== 'SENT' ? String(input.errorMessage ?? '').slice(0, 1000) : null;
  const providerMessageId = input.status === 'SENT' ? input.providerMessageId : null;

  // Read only the row owned by this lease and its still-CLAIMED attempt.
  // The subsequent D1 batch repeats both guards atomically before changing either record.
  const current = await env.DB.prepare(`
    SELECT m.attempts, m.max_attempts
    FROM outbound_messages m
    WHERE m.id = ? AND m.status = 'PENDING' AND m.lease_token = ?
      AND EXISTS (
        SELECT 1 FROM outbound_attempts a
        WHERE a.outbound_message_id = m.id
          AND a.lease_token = ? AND a.status = 'CLAIMED'
      )
  `).bind(input.outboundMessageId, input.leaseToken, input.leaseToken).first();
  if (!current) return { kind: 'lease_lost' };

  const attempts = Number(current.attempts ?? 1);
  const maxAttempts = Number(current.max_attempts ?? 5);
  const exhausted = requestedRetryable && attempts >= maxAttempts;
  const canRetry = requestedRetryable && !exhausted;
  const deadLetteredAt = input.status === 'FAILED' && !canRetry && deliveryUncertain === 0
    ? timestamp
    : null;
  const nextAttemptAt = canRetry
    ? new Date(Date.parse(timestamp) + computeRetryDelayMs(attempts)).toISOString()
    : null;

  const messageUpdate = env.DB.prepare(`
    UPDATE outbound_messages
    SET status = ?, delivery_uncertain = ?, retryable = ?,
        provider_message_id = COALESCE(?, provider_message_id),
        last_error = ?, next_attempt_at = ?, dead_lettered_at = ?,
        lease_token = NULL, lease_expires_at = NULL, updated_at = ?
    WHERE id = ? AND status = 'PENDING' AND lease_token = ?
      AND EXISTS (
        SELECT 1 FROM outbound_attempts
        WHERE outbound_attempts.outbound_message_id = outbound_messages.id
          AND lease_token = ? AND status = 'CLAIMED'
      )
  `).bind(
    storedStatus,
    deliveryUncertain,
    canRetry ? 1 : 0,
    providerMessageId,
    errorMessage,
    nextAttemptAt,
    deadLetteredAt,
    timestamp,
    input.outboundMessageId,
    input.leaseToken,
    input.leaseToken,
  );
  const attemptUpdate = env.DB.prepare(`
    UPDATE outbound_attempts
    SET status = ?, delivery_uncertain = ?, retryable = ?, provider_message_id = ?,
        error_code = ?, error_message = ?, completed_at = ?
    WHERE outbound_message_id = ? AND lease_token = ? AND status = 'CLAIMED'
      AND EXISTS (
        SELECT 1 FROM outbound_messages
        WHERE id = outbound_attempts.outbound_message_id
          AND status = ? AND lease_token IS NULL AND updated_at = ?
      )
  `).bind(
    storedStatus,
    deliveryUncertain,
    canRetry ? 1 : 0,
    providerMessageId,
    input.errorCode ?? null,
    errorMessage,
    timestamp,
    input.outboundMessageId,
    input.leaseToken,
    storedStatus,
    timestamp,
  );
  const results = await env.DB.batch([messageUpdate, attemptUpdate]);
  if (Number(results?.[0]?.meta?.changes ?? 0) !== 1 || Number(results?.[1]?.meta?.changes ?? 0) !== 1) {
    return { kind: 'lease_lost' };
  }
  return { kind: 'recorded', status: input.status };
}

export { OUTBOUND_KINDS };
