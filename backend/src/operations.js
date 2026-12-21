const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const ALLOWED_STATUSES = new Set(['PENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED']);
const ALLOWED_KINDS = new Set(['CUSTOMER_TEXT', 'CUSTOMER_IMAGE', 'ADMIN_NOTIFICATION']);

export function parseOperationsLimit(value) {
  const parsed = Number.parseInt(String(value ?? DEFAULT_LIMIT), 10);
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_LIMIT;
  return Math.min(parsed, MAX_LIMIT);
}

export function parseOperationsFilter(value, allowed) {
  if (!value) return null;
  return allowed.has(value) ? value : null;
}

function since24Hours(timestamp) {
  return new Date(Date.parse(timestamp) - (24 * 60 * 60 * 1000)).toISOString();
}

export async function getOperationsSummary(env, timestamp = new Date().toISOString()) {
  const [queue, attempts, byStatus, byKind, recentFailures, recentMessages, orders] = await Promise.all([
    env.DB.prepare(`
      SELECT
        COUNT(*) AS total_messages,
        COALESCE(SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END), 0) AS pending_messages,
        COALESCE(SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END), 0) AS failed_messages,
        COALESCE(SUM(CASE WHEN delivery_uncertain = 1 THEN 1 ELSE 0 END), 0) AS uncertain_messages,
        COALESCE(SUM(CASE WHEN status IN ('SENT', 'DELIVERED', 'READ') THEN 1 ELSE 0 END), 0) AS completed_messages,
        COALESCE(SUM(CASE WHEN lease_token IS NOT NULL AND lease_expires_at > ? THEN 1 ELSE 0 END), 0) AS active_leases,
        COALESCE(SUM(CASE WHEN lease_token IS NOT NULL AND lease_expires_at <= ? THEN 1 ELSE 0 END), 0) AS expired_leases
      FROM outbound_messages
    `).bind(timestamp, timestamp).first(),
    env.DB.prepare(`
      SELECT COUNT(*) AS attempts_24h,
        COALESCE(SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END), 0) AS failed_attempts_24h,
        COALESCE(SUM(CASE WHEN status = 'SENT' THEN 1 ELSE 0 END), 0) AS sent_attempts_24h
      FROM outbound_attempts WHERE created_at >= ?
    `).bind(since24Hours(timestamp)).first(),
    env.DB.prepare(
      'SELECT status, COUNT(*) AS count FROM outbound_messages GROUP BY status ORDER BY status',
    ).all(),
    env.DB.prepare(
      'SELECT kind, COUNT(*) AS count FROM outbound_messages GROUP BY kind ORDER BY kind',
    ).all(),
    env.DB.prepare(`
      SELECT a.id, a.outbound_message_id, a.attempt_no, a.status, a.error_code,
        a.error_message, a.created_at, a.completed_at, m.kind, m.order_id
      FROM outbound_attempts a
      JOIN outbound_messages m ON m.id = a.outbound_message_id
      WHERE a.status = 'FAILED'
      ORDER BY a.created_at DESC LIMIT 20
    `).all(),
    env.DB.prepare(`
      SELECT id, order_id, recipient_provider_user_id, kind, status, attempts, delivery_uncertain, retryable,
        provider_message_id, last_error, last_attempt_at, lease_expires_at, created_at, updated_at
      FROM outbound_messages ORDER BY updated_at DESC LIMIT 20
    `).all(),
    env.DB.prepare(
      'SELECT status, COUNT(*) AS count FROM orders GROUP BY status ORDER BY status',
    ).all(),
  ]);

  return {
    generatedAt: timestamp,
    queue,
    attempts,
    messagesByStatus: byStatus.results,
    messagesByKind: byKind.results,
    ordersByStatus: orders.results,
    recentFailures: recentFailures.results,
    recentMessages: recentMessages.results.map(({ lease_expires_at: leaseExpiresAt, ...message }) => ({
      ...message,
      leaseExpiresAt,
      hasActiveLease: Boolean(leaseExpiresAt && Date.parse(leaseExpiresAt) > Date.parse(timestamp)),
    })),
  };
}

export async function listOperationsMessages(env, filters = {}) {
  const limit = parseOperationsLimit(filters.limit);
  const status = parseOperationsFilter(filters.status, ALLOWED_STATUSES);
  const kind = parseOperationsFilter(filters.kind, ALLOWED_KINDS);
  const result = await env.DB.prepare(`
    SELECT id, order_id, recipient_provider_user_id, kind, status, attempts, delivery_uncertain, retryable,
      provider_message_id, last_error, last_attempt_at, lease_expires_at, created_at, updated_at
    FROM outbound_messages
    WHERE (? IS NULL OR status = ?) AND (? IS NULL OR kind = ?)
    ORDER BY updated_at DESC LIMIT ?
  `).bind(status, status, kind, kind, limit).all();
  return {
    limit,
    status,
    kind,
    messages: result.results,
  };
}

export async function listOperationsAttempts(env, filters = {}) {
  const limit = parseOperationsLimit(filters.limit);
  const status = filters.status === 'FAILED' || filters.status === 'SENT' || filters.status === 'CLAIMED'
    ? filters.status
    : null;
  const result = await env.DB.prepare(`
    SELECT a.id, a.outbound_message_id, a.attempt_no, a.status, a.delivery_uncertain, a.retryable, a.provider_message_id,
      a.error_code, a.error_message, a.created_at, a.completed_at, m.kind, m.order_id
    FROM outbound_attempts a
    JOIN outbound_messages m ON m.id = a.outbound_message_id
    WHERE (? IS NULL OR a.status = ?)
    ORDER BY a.created_at DESC LIMIT ?
  `).bind(status, status, limit).all();
  return { limit, status, attempts: result.results };
}
