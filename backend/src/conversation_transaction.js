import {
  SESSION_STATES, categoryMenu, confirmationMessage, isResetCommand,
  isStartCommand, parseCategorySelection, parsePaymentMethod, paymentMenu,
} from './conversation.js';

const EVENT_LEASE_MS = 2 * 60 * 1000;
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_SESSION_COMMIT_RETRIES = 3;
const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;
const expiresAt = (timestamp) => new Date(Date.parse(timestamp) + SESSION_TTL_MS).toISOString();

export async function claimWebhookEvent(event, rawBody, env, timestamp) {
  const token = newId('event_lease');
  const leaseExpiresAt = new Date(Date.parse(timestamp) + EVENT_LEASE_MS).toISOString();
  const conversationRequired = event.eventType === 'message.text' && Boolean(event.providerUserId);
  const inserted = await env.DB.prepare(`
    INSERT OR IGNORE INTO message_events(
      provider_event_id, payload_hash, event_type, payload_json, status,
      first_seen_at, last_seen_at, processing_token, processing_lease_expires_at,
      processing_attempts, conversation_required
    ) VALUES (?, ?, ?, ?, 'PROCESSING', ?, ?, ?, ?, 1, ?)
  `).bind(
    event.providerEventId, event.payloadHash, event.eventType, rawBody,
    timestamp, timestamp, token, leaseExpiresAt, conversationRequired ? 1 : 0,
  ).run();
  if (Number(inserted?.meta?.changes ?? 0) === 1) return { kind: 'claimed', token };

  let existing = await env.DB.prepare(`
    SELECT payload_hash, status, processing_token, processing_lease_expires_at
    FROM message_events WHERE provider_event_id = ?
  `).bind(event.providerEventId).first();
  if (!existing) return { kind: 'unavailable' };
  if (existing.payload_hash !== event.payloadHash) return { kind: 'payload_conflict' };

  if (existing.status === 'PROCESSED') {
    await env.DB.prepare('UPDATE message_events SET last_seen_at = ? WHERE provider_event_id = ?')
      .bind(timestamp, event.providerEventId).run();
    return { kind: 'duplicate', status: 'PROCESSED', inProgress: false };
  }

  if (existing.status === 'PROCESSING') {
    const expired = existing.processing_lease_expires_at
      && Date.parse(existing.processing_lease_expires_at) <= Date.parse(timestamp);
    // Pre-v6 PROCESSING rows have no fencing lease; do not reclaim them blindly.
    if (expired && existing.processing_token) {
      const reclaimed = await env.DB.prepare(`
        UPDATE message_events
        SET processing_token = ?, processing_lease_expires_at = ?,
            processing_attempts = processing_attempts + 1, last_seen_at = ?
        WHERE provider_event_id = ? AND status = 'PROCESSING'
          AND processing_token = ? AND processing_lease_expires_at = ?
          AND processing_lease_expires_at <= ?
      `).bind(
        token, leaseExpiresAt, timestamp, event.providerEventId,
        existing.processing_token, existing.processing_lease_expires_at, timestamp,
      ).run();
      if (Number(reclaimed?.meta?.changes ?? 0) === 1) {
        return { kind: 'claimed', token, recovered: true };
      }
      existing = await env.DB.prepare(
        'SELECT status FROM message_events WHERE provider_event_id = ?',
      ).bind(event.providerEventId).first();
      if (existing?.status === 'PROCESSED') {
        return { kind: 'duplicate', status: 'PROCESSED', inProgress: false };
      }
    }
    return { kind: 'duplicate', status: 'PROCESSING', inProgress: true };
  }

  if (existing.status === 'FAILED' || existing.status === 'RECEIVED') {
    return { kind: 'quarantined', status: existing.status };
  }
  return { kind: 'unavailable' };
}

async function loadAvailableCategories(env) {
  const result = await env.DB.prepare(`
    SELECT c.id, c.name,
      COALESCE(SUM(CASE WHEN cards.status = 'AVAILABLE' THEN 1 ELSE 0 END), 0) AS available_count
    FROM categories c LEFT JOIN cards ON cards.category_id = c.id
    WHERE c.active = 1 GROUP BY c.id HAVING available_count > 0
    ORDER BY c.sort_order ASC, c.id ASC
  `).all();
  return result.results;
}

async function loadContext(event, env) {
  const row = await env.DB.prepare(`
    SELECT c.id AS customer_id, s.state, s.selected_category_id,
      s.payment_method_claim, s.expires_at, s.revision, s.last_event_id AS last_event_id
    FROM customers c LEFT JOIN conversation_sessions s ON s.customer_id = c.id
    WHERE c.provider_user_id = ?
  `).bind(event.providerUserId).first();
  if (!row || row.state === null || row.state === undefined) return { session: null, revision: 0 };
  return { session: row, revision: Number(row.revision ?? 0) };
}

async function planConversation(event, env, timestamp, context) {
  const session = context.session;
  const expired = session?.expires_at && Date.parse(session.expires_at) <= Date.parse(timestamp);
  const state = expired ? SESSION_STATES.START : session?.state ?? SESSION_STATES.START;
  const text = event.messageText ?? '';

  if (isResetCommand(text)) return {
    state: SESSION_STATES.START, selectedCategoryId: null, paymentMethodClaim: null,
    replyPreview: 'تم إلغاء الجلسة. أرسل «ابدأ» لعرض الفئات.', persistSession: true,
  };
  if (state === SESSION_STATES.START || isStartCommand(text)) {
    const categories = await loadAvailableCategories(env);
    return {
      state: SESSION_STATES.SELECT_CATEGORY, selectedCategoryId: null, paymentMethodClaim: null,
      replyPreview: categoryMenu(categories), persistSession: true,
    };
  }
  if (state === SESSION_STATES.SELECT_CATEGORY) {
    const categories = await loadAvailableCategories(env);
    const selected = parseCategorySelection(text, categories);
    if (!selected) return {
      state, selectedCategoryId: session.selected_category_id,
      paymentMethodClaim: session.payment_method_claim,
      replyPreview: `اختيار غير مفهوم.\n${categoryMenu(categories)}`, persistSession: false,
    };
    return {
      state: SESSION_STATES.PAYMENT_METHOD, selectedCategoryId: selected.id, paymentMethodClaim: null,
      replyPreview: `اخترت فئة ${selected.name}.\n${paymentMenu()}`, persistSession: true,
    };
  }
  if (state === SESSION_STATES.PAYMENT_METHOD) {
    const paymentMethod = parsePaymentMethod(text);
    if (!paymentMethod) return {
      state, selectedCategoryId: session.selected_category_id,
      paymentMethodClaim: session.payment_method_claim,
      replyPreview: paymentMenu(), persistSession: false,
    };
    const category = await env.DB.prepare('SELECT id, name FROM categories WHERE id = ?')
      .bind(session.selected_category_id).first();
    if (!category) return {
      state: SESSION_STATES.START, selectedCategoryId: null, paymentMethodClaim: null,
      replyPreview: 'الفئة لم تعد متاحة. أرسل «ابدأ» للمحاولة من جديد.', persistSession: true,
    };
    return {
      state: SESSION_STATES.CONFIRM, selectedCategoryId: category.id, paymentMethodClaim: paymentMethod,
      replyPreview: confirmationMessage(category, paymentMethod), persistSession: true,
    };
  }
  return {
    state: SESSION_STATES.START, selectedCategoryId: null, paymentMethodClaim: null,
    replyPreview: 'أرسل «ابدأ» لبدء محادثة جديدة.', persistSession: true,
  };
}

export async function commitConversationEvent(event, env, timestamp, token) {
  for (let attempt = 0; attempt < MAX_SESSION_COMMIT_RETRIES; attempt += 1) {
    const owned = await env.DB.prepare(`
      SELECT 1 FROM message_events
      WHERE provider_event_id = ? AND status = 'PROCESSING' AND processing_token = ?
    `).bind(event.providerEventId, token).first();
    if (!owned) return { kind: 'lease_lost' };

    const context = await loadContext(event, env);
    const plan = await planConversation(event, env, timestamp, context);
    const targetRevision = context.revision + (plan.persistSession ? 1 : 0);
    const customer = env.DB.prepare(`
      INSERT INTO customers(id, provider_user_id, wa_id, display_name, last_seen_at, created_at, updated_at)
      SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM message_events
        WHERE provider_event_id = ? AND status = 'PROCESSING' AND processing_token = ?
      )
      ON CONFLICT(provider_user_id) DO UPDATE SET
        wa_id = COALESCE(excluded.wa_id, customers.wa_id),
        display_name = COALESCE(excluded.display_name, customers.display_name),
        last_seen_at = excluded.last_seen_at, updated_at = excluded.updated_at
    `).bind(
      newId('customer'), event.providerUserId, event.waId, event.displayName,
      timestamp, timestamp, timestamp, event.providerEventId, token,
    );

    let sessionWrite;
    if (plan.persistSession && context.session) {
      sessionWrite = env.DB.prepare(`
        UPDATE conversation_sessions
        SET state = ?, selected_category_id = ?, payment_method_claim = ?,
            expires_at = ?, updated_at = ?, revision = revision + 1, last_event_id = ?
        WHERE customer_id = (SELECT id FROM customers WHERE provider_user_id = ?)
          AND revision = ?
          AND EXISTS (
            SELECT 1 FROM message_events
            WHERE provider_event_id = ? AND status = 'PROCESSING' AND processing_token = ?
          )
      `).bind(
        plan.state, plan.selectedCategoryId, plan.paymentMethodClaim, expiresAt(timestamp), timestamp,
        event.providerEventId, event.providerUserId, context.revision, event.providerEventId, token,
      );
    } else if (plan.persistSession) {
      sessionWrite = env.DB.prepare(`
        INSERT INTO conversation_sessions(
          customer_id, state, selected_category_id, payment_method_claim, expires_at, updated_at, revision, last_event_id
        )
        SELECT c.id, ?, ?, ?, ?, ?, 1, ? FROM customers c
        WHERE c.provider_user_id = ?
          AND NOT EXISTS (SELECT 1 FROM conversation_sessions s WHERE s.customer_id = c.id)
          AND EXISTS (
            SELECT 1 FROM message_events
            WHERE provider_event_id = ? AND status = 'PROCESSING' AND processing_token = ?
          )
      `).bind(
        plan.state, plan.selectedCategoryId, plan.paymentMethodClaim, expiresAt(timestamp), timestamp,
        event.providerEventId, event.providerUserId, event.providerEventId, token,
      );
    } else {
      sessionWrite = env.DB.prepare(`
        UPDATE conversation_sessions SET revision = revision
        WHERE customer_id = (SELECT id FROM customers WHERE provider_user_id = ?)
          AND revision = ? AND last_event_id IS ?
          AND EXISTS (
            SELECT 1 FROM message_events
            WHERE provider_event_id = ? AND status = 'PROCESSING' AND processing_token = ?
          )
      `).bind(event.providerUserId, context.revision, context.lastEventId ?? null, event.providerEventId, token);
    }

    const markReady = env.DB.prepare(`
      UPDATE message_events
      SET conversation_customer_id = (SELECT id FROM customers WHERE provider_user_id = ?),
          conversation_committed = 1
      WHERE provider_event_id = ? AND status = 'PROCESSING' AND processing_token = ?
        AND EXISTS (
          SELECT 1 FROM conversation_sessions s
          JOIN customers c ON c.id = s.customer_id
          WHERE c.provider_user_id = ? AND s.revision = ? AND s.last_event_id IS ?
        )
    `).bind(event.providerUserId, event.providerEventId, token, event.providerUserId, targetRevision, plan.persistSession ? event.providerEventId : (context.lastEventId ?? null));

    const reply = env.DB.prepare(`
      INSERT INTO outbound_messages(
        id, order_id, recipient_provider_user_id, kind, body, source_event_id,
        status, attempts, created_at, updated_at
      )
      SELECT ?, NULL, c.provider_user_id, 'CUSTOMER_TEXT', ?, e.provider_event_id,
        'PENDING', 0, ?, ?
      FROM customers c JOIN message_events e ON e.provider_event_id = ?
      WHERE c.provider_user_id = ? AND e.status = 'PROCESSING'
        AND e.processing_token = ? AND e.conversation_committed = 1
    `).bind(
      newId('outbound'), plan.replyPreview, timestamp, timestamp,
      event.providerEventId, event.providerUserId, token,
    );

    const audit = env.DB.prepare(`
      INSERT INTO audit_logs(actor_type, actor_id, action, entity_type, entity_id, details_json, created_at)
      SELECT 'WHATSAPP', ?, 'WEBHOOK_RECEIVED', 'MESSAGE_EVENT', ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM message_events
        WHERE provider_event_id = ? AND status = 'PROCESSING' AND processing_token = ?
      )
    `).bind(
      event.providerUserId, event.providerEventId,
      JSON.stringify({ eventType: event.eventType }), timestamp, event.providerEventId, token,
    );

    const complete = env.DB.prepare(`
      UPDATE message_events
      SET status = 'PROCESSED', processed_at = ?,
          processing_token = NULL, processing_lease_expires_at = NULL
      WHERE provider_event_id = ? AND status = 'PROCESSING' AND processing_token = ?
    `).bind(timestamp, event.providerEventId, token);

    try {
      const results = await env.DB.batch([customer, sessionWrite, markReady, reply, audit, complete]);
      const counts = results.map((result) => Number(result?.meta?.changes ?? 0));
      if (counts.every((count) => count === 1)) {
        return { kind: 'committed', conversation: { state: plan.state, replyPreview: plan.replyPreview } };
      }
      const stillOwned = await env.DB.prepare(`
        SELECT 1 FROM message_events
        WHERE provider_event_id = ? AND status = 'PROCESSING' AND processing_token = ?
      `).bind(event.providerEventId, token).first();
      if (!stillOwned) return { kind: 'lease_lost' };
    } catch (error) {
      const stillOwned = await env.DB.prepare(`
        SELECT 1 FROM message_events
        WHERE provider_event_id = ? AND status = 'PROCESSING' AND processing_token = ?
      `).bind(event.providerEventId, token).first();
      if (!stillOwned) return { kind: 'lease_lost' };
      if (!String(error?.message ?? '').includes('conversation_')) throw error;
    }
  }
  // No side effects survived the failed CAS batches. Expire this claim so a
  // provider retry can recover it immediately instead of receiving an active-lease 200.
  await env.DB.prepare(`
    UPDATE message_events SET processing_lease_expires_at = ?
    WHERE provider_event_id = ? AND status = 'PROCESSING' AND processing_token = ?
  `).bind(timestamp, event.providerEventId, token).run();
  return { kind: 'retry_later' };
}
