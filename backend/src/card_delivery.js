function requiredString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${name}_required`);
  return value.trim();
}

export function buildCardDeliveryText({ username, password, plan }) {
  const safeUsername = requiredString(username, 'card_username');
  const safePassword = requiredString(password, 'card_password');
  const lines = [
    'بيانات الكارت',
    `اسم المستخدم: ${safeUsername}`,
    `كلمة المرور: ${safePassword}`,
  ];
  if (typeof plan === 'string' && plan.trim() !== '') lines.push(`الباقة: ${plan.trim()}`);
  const body = lines.join('\n');
  if (body.length > 4096) throw new Error('card_delivery_text_too_long');
  return body;
}

export async function composeCardDeliveryContent({ message, env, decryptCardPassword }) {
  if (!message || typeof message !== 'object') throw new Error('message_required');
  if (message.kind !== 'CUSTOMER_TEXT') throw new Error('card_text_message_required');
  const leaseToken = requiredString(message.lease_token, 'lease_token');
  if (typeof decryptCardPassword !== 'function') throw new Error('card_decryptor_required');
  if (!env?.DB?.prepare) throw new Error('database_required');

  const card = await env.DB.prepare(`
    SELECT m.id AS outbound_message_id, m.kind, m.status AS message_status, m.lease_token,
      o.status AS order_status, c.id AS card_id, c.status AS card_status,
      c.username, c.password_ciphertext, c.plan
    FROM outbound_messages m
    JOIN orders o ON o.id = m.order_id
    JOIN cards c ON c.id = o.card_id
    WHERE m.id = ? AND m.lease_token = ?
  `).bind(message.id, leaseToken).first();

  if (!card || card.outbound_message_id !== message.id) throw new Error('card_delivery_record_not_found');
  if (card.lease_token !== leaseToken) throw new Error('card_delivery_lease_mismatch');
  if (card.message_status !== 'PENDING' || card.order_status !== 'ISSUED' || card.card_status !== 'ISSUED') {
    throw new Error('card_delivery_state_not_ready');
  }
  if (!requiredString(card.password_ciphertext, 'password_ciphertext')) {
    throw new Error('password_ciphertext_required');
  }

  const cardId = requiredString(card.card_id, 'card_id');
  let password;
  try {
    password = await decryptCardPassword(card.password_ciphertext, env, { cardId });
  } catch {
    throw new Error('card_password_decryption_failed');
  }

  return {
    body: buildCardDeliveryText({
      username: card.username,
      password,
      plan: card.plan,
    }),
  };
}

export function buildAdminNotificationText({
  orderId,
  customerWaId,
  categoryName,
  username,
  password,
  plan,
  paymentMethodClaim,
  issuedAt,
  customerDeliveryStatus = 'PENDING',
}) {
  const safeOrderId = requiredString(orderId, 'order_id');
  const safeCustomer = requiredString(customerWaId, 'customer_wa_id');
  const safeCategory = requiredString(categoryName, 'category_name');
  const safeUsername = requiredString(username, 'card_username');
  const safePassword = requiredString(password, 'card_password');
  const safePayment = requiredString(paymentMethodClaim, 'payment_method_claim');
  const safeStatus = requiredString(customerDeliveryStatus, 'customer_delivery_status');
  const lines = [
    'إشعار صرف كارت',
    `رقم العملية: ${safeOrderId}`,
    `رقم العميل: ${safeCustomer}`,
    `الفئة: ${safeCategory}`,
    `اسم المستخدم: ${safeUsername}`,
    `كلمة المرور: ${safePassword}`,
  ];
  if (typeof plan === 'string' && plan.trim() !== '') lines.push(`الباقة: ${plan.trim()}`);
  lines.push(`وسيلة الدفع (إقرار العميل): ${safePayment}`);
  if (typeof issuedAt === 'string' && issuedAt.trim() !== '') lines.push(`الوقت: ${issuedAt.trim()}`);
  lines.push(`حالة إرسال العميل: ${safeStatus}`);
  const body = lines.join('\n');
  if (body.length > 4096) throw new Error('admin_notification_text_too_long');
  return body;
}

export async function composeAdminNotificationContent({ message, env, decryptCardPassword }) {
  if (!message || typeof message !== 'object') throw new Error('message_required');
  if (message.kind !== 'ADMIN_NOTIFICATION') throw new Error('admin_notification_message_required');
  const leaseToken = requiredString(message.lease_token, 'lease_token');
  if (typeof decryptCardPassword !== 'function') throw new Error('card_decryptor_required');
  if (!env?.DB?.prepare) throw new Error('database_required');

  const record = await env.DB.prepare(`
    SELECT m.id AS outbound_message_id, m.kind, m.status AS message_status, m.lease_token,
      o.id AS order_id, o.payment_method_claim, o.status AS order_status,
      c.id AS card_id, c.status AS card_status, c.username, c.password_ciphertext, c.plan, c.issued_at,
      cat.name AS category_name,
      COALESCE(cust.wa_id, cust.provider_user_id) AS customer_wa_id,
      (
        SELECT om.status FROM outbound_messages om
        WHERE om.order_id = o.id AND om.kind = 'CUSTOMER_TEXT'
        LIMIT 1
      ) AS customer_delivery_status
    FROM outbound_messages m
    JOIN orders o ON o.id = m.order_id
    JOIN cards c ON c.id = o.card_id
    JOIN categories cat ON cat.id = c.category_id
    JOIN customers cust ON cust.id = o.customer_id
    WHERE m.id = ? AND m.lease_token = ?
  `).bind(message.id, leaseToken).first();

  if (!record || record.outbound_message_id !== message.id) {
    throw new Error('card_delivery_record_not_found');
  }
  if (record.lease_token !== leaseToken) throw new Error('card_delivery_lease_mismatch');
  if (record.message_status !== 'PENDING' || record.order_status !== 'ISSUED' || record.card_status !== 'ISSUED') {
    throw new Error('card_delivery_state_not_ready');
  }
  requiredString(record.password_ciphertext, 'password_ciphertext');

  const cardId = requiredString(record.card_id, 'card_id');
  let password;
  try {
    password = await decryptCardPassword(record.password_ciphertext, env, { cardId });
  } catch {
    throw new Error('card_password_decryption_failed');
  }

  return {
    body: buildAdminNotificationText({
      orderId: record.order_id,
      customerWaId: record.customer_wa_id,
      categoryName: record.category_name,
      username: record.username,
      password,
      plan: record.plan,
      paymentMethodClaim: record.payment_method_claim,
      issuedAt: record.issued_at,
      customerDeliveryStatus: record.customer_delivery_status || 'PENDING',
    }),
  };
}
