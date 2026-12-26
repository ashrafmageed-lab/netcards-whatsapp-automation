const OUTBOUND_KINDS = new Set(['CUSTOMER_TEXT', 'CUSTOMER_IMAGE', 'ADMIN_NOTIFICATION']);
const RESULT_STATUSES = new Set(['SENT', 'FAILED']);
const LEASE_MS = 5 * 60 * 1000;
const BASE_RETRY_DELAY_MS = 30 * 1000;
const MAX_RETRY_DELAY_MS = 30 * 60 * 1000;

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

export function computeRetryDelayMs(attemptNo) {
  const normalized = Number.isInteger(attemptNo) && attemptNo > 0 ? attemptNo : 1;
  return Math.min(BASE_RETRY_DELAY_MS * (2 ** (normalized - 1)), MAX_RETRY_DELAY_MS);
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
  if (input.status === 'SENT' && (typeof input.providerMessageId !== 'string' || input.providerMessageId.trim() === '')) {
    return { ok: false, error: 'provider_message_id_required' };
  }
  return { ok: true };
}

export async function enqueueOutboundMessages(orderId, env, timestamp = new Date().toISOString()) {
  const adminWaId = typeof env?.ADMIN_WA_ID === 'string' && env.ADMIN_WA_ID.trim() !== ''
    ? env.ADMIN_WA_ID.trim()
    : null;
  const textId = newId('outbound');
  const imageId = newId('outbound');
  const common = [timestamp, timestamp, orderId];
  const statements = [
    env.DB.prepare(`
      INSERT OR IGNORE INTO outbound_messages(
        id, order_id, recipient_provider_user_id, kind, status, attempts, created_at, updated_at
      )
      SELECT ?, o.id, c.provider_user_id, 'CUSTOMER_TEXT', 'PENDING', 0, ?, ?
      FROM orders o JOIN customers c ON c.id = o.customer_id
      WHERE o.id = ? AND o.status = 'ISSUED'
    `).bind(textId, ...common),
    env.DB.prepare(`
      INSERT OR IGNORE INTO outbound_messages(
        id, order_id, recipient_provider_user_id, kind, status, attempts, created_at, updated_at
      )
      SELECT ?, o.id, c.provider_user_id, 'CUSTOMER_IMAGE', 'PENDING', 0, ?, ?
      FROM orders o JOIN customers c ON c.id = o.customer_id
      WHERE o.id = ? AND o.status = 'ISSUED'
    `).bind(imageId, ...common),
  ];
  if (adminWaId) {
    statements.push(env.DB.prepare(`
      INSERT OR IGNORE INTO outbound_messages(
        id, order_id, recipient_provider_user_id, kind, status, attempts, created_at, updated_at
      )
      SELECT ?, o.id, ?, 'ADMIN_NOTIFICATION', 'PENDING', 0, ?, ?
      FROM orders o
      WHERE o.id = ? AND o.status = 'ISSUED'
    `).bind(newId('outbound'), adminWaId, timestamp, timestamp, orderId));
  }
  const results = await env.DB.batch(statements);
  const queued = results.reduce((sum, item) => sum + Number(item?.meta?.changes ?? 0), 0);
  const expectedCount = adminWaId ? 3 : 2;
  if (queued === 0) {
    const existing = await env.DB.prepare(
      'SELECT COUNT(*) AS count FROM outbound_messages WHERE order_id = ?',
    ).bind(orderId).first();
    if (Number(existing?.count ?? 0) < expectedCount) throw new Error('outbound_enqueue_failed');
  }
  return { queued: Math.min(queued, expectedCount) };
}

export async function claimOutboundMessage(input, env, timestamp = new Date().toISOString()) {
  const validation = validateOutboundMessageInput(input);
  if (!validation.ok) return { kind: 'invalid', error: validation.error };
  const leaseToken = newId('lease');
  const leaseExpiresAt = new Date(Date.parse(timestamp) + LEASE_MS).toISOString();

  const expirePreviousAttempt = env.DB.prepare(`
    UPDATE outbound_attempts
    SET status = 'FAILED', error_code = 'LEASE_EXPIRED',
        error_message = 'worker lease expired before completion', completed_at = ?
    WHERE outbound_message_id = ? AND status = 'CLAIMED'
      AND EXISTS (
        SELECT 1 FROM outbound_messages
        WHERE id = outbound_attempts.outbound_message_id
          AND status = 'PENDING' AND lease_expires_at <= ?
      )
  `).bind(timestamp, input.outboundMessageId, timestamp);

  const deadLetterExpired = env.DB.prepare(`
    UPDATE outbound_messages
    SET status = 'FAILED',
        dead_lettered_at = ?,
        next_attempt_at = NULL,
        last_error = 'LEASE_EXPIRED: max_attempts_reached',
        lease_token = NULL,
        lease_expires_at = NULL,
        updated_at = ?
    WHERE id = ? AND status = 'PENDING'
      AND lease_expires_at <= ?
      AND dead_lettered_at IS NULL
      AND attempts >= max_attempts
  `).bind(timestamp, timestamp, input.outboundMessageId, timestamp);

  const claim = env.DB.prepare(`
    UPDATE outbound_messages
    SET status = 'PENDING',
        attempts = attempts + 1,
        last_attempt_at = ?,
        next_attempt_at = NULL,
        lease_token = ?,
        lease_expires_at = ?,
        updated_at = ?
    WHERE id = ? AND status IN ('PENDING', 'FAILED')
      AND dead_lettered_at IS NULL
      AND attempts < max_attempts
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
  const results = await env.DB.batch([expirePreviousAttempt, deadLetterExpired, claim, attempt]);
  if (Number(results?.[2]?.meta?.changes ?? 0) !== 1 || Number(results?.[3]?.meta?.changes ?? 0) !== 1) {
    return { kind: 'not_claimed' };
  }

  const message = await env.DB.prepare(`
    SELECT id, order_id, recipient_provider_user_id, kind, status, attempts, max_attempts, lease_token, lease_expires_at
    FROM outbound_messages WHERE id = ?
  `).bind(input.outboundMessageId).first();
  return { kind: 'claimed', message };
}

export async function recordOutboundResult(input, env, timestamp = new Date().toISOString()) {
  const validation = validateOutboundResultInput(input);
  if (!validation.ok) return { kind: 'invalid', error: validation.error };
  const errorMessage = input.status === 'FAILED' ? String(input.errorMessage ?? '').slice(0, 1000) : null;
  const providerMessageId = input.status === 'SENT' ? input.providerMessageId : null;
  const retryable = input.retryable !== false;

  let nextAttemptAt = null;
  let deadLetteredAt = null;
  if (input.status === 'FAILED') {
    const current = await env.DB.prepare(
      'SELECT attempts, max_attempts FROM outbound_messages WHERE id = ? AND lease_token = ?',
    ).bind(input.outboundMessageId, input.leaseToken).first();
    if (!current) return { kind: 'lease_lost' };
    const attempts = Number(current.attempts ?? 1);
    const maxAttempts = Number(current.max_attempts ?? 5);
    if (!retryable || attempts >= maxAttempts) {
      deadLetteredAt = timestamp;
      nextAttemptAt = null;
    } else {
      const explicitDelay = Number(input.retryDelayMs);
      const delayMs = Number.isFinite(explicitDelay) && explicitDelay >= 0
        ? Math.min(explicitDelay, MAX_RETRY_DELAY_MS)
        : computeRetryDelayMs(attempts);
      nextAttemptAt = new Date(Date.parse(timestamp) + delayMs).toISOString();
    }
  }

  const messageUpdate = env.DB.prepare(`
    UPDATE outbound_messages
    SET status = ?,
        provider_message_id = COALESCE(?, provider_message_id),
        last_error = ?,
        next_attempt_at = ?,
        dead_lettered_at = ?,
        lease_token = NULL,
        lease_expires_at = NULL,
        updated_at = ?
    WHERE id = ? AND status = 'PENDING' AND lease_token = ?
  `).bind(
    input.status,
    providerMessageId,
    errorMessage,
    nextAttemptAt,
    deadLetteredAt,
    timestamp,
    input.outboundMessageId,
    input.leaseToken,
  );
  const attemptUpdate = env.DB.prepare(`
    UPDATE outbound_attempts
    SET status = ?, provider_message_id = ?, error_code = ?, error_message = ?, completed_at = ?
    WHERE outbound_message_id = ? AND lease_token = ? AND status = 'CLAIMED'
  `).bind(
    input.status,
    providerMessageId,
    input.errorCode ?? null,
    errorMessage,
    timestamp,
    input.outboundMessageId,
    input.leaseToken,
  );
  const results = await env.DB.batch([messageUpdate, attemptUpdate]);
  if (Number(results?.[0]?.meta?.changes ?? 0) !== 1 || Number(results?.[1]?.meta?.changes ?? 0) !== 1) {
    return { kind: 'lease_lost' };
  }
  return {
    kind: 'recorded',
    status: input.status,
    deadLettered: Boolean(deadLetteredAt),
    nextAttemptAt,
  };
}

export { BASE_RETRY_DELAY_MS, MAX_RETRY_DELAY_MS, OUTBOUND_KINDS };
