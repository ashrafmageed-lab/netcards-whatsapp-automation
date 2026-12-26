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
      o.status AS order_status, c.status AS card_status,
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

  let password;
  try {
    password = await decryptCardPassword(card.password_ciphertext, env);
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
