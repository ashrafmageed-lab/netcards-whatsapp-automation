// Server-side voucher ticket generator adapted from the visual design of:
// ashrafmageed-lab/NetCards -> app/src/main/java/com/example/cardsmanager/share/VoucherTicketGenerator.kt
// (1000x620 deep-slate card #1E293B, royal-blue header #2563EB, teal plan badge #0D9488,
//  ticket notches, dashed divider #475569, sky-blue username #38BDF8, mint password #4ADE80,
//  footer date, and decorative barcode lines).
// Credentials are rendered strictly in memory and never stored in DB or logs.

function requiredString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${name}_required`);
  return value.trim();
}

export function escapeXml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]));
}

function formatIssueDate(value) {
  const date = value ? new Date(value) : new Date();
  if (!Number.isFinite(date.getTime())) return '';
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}/${month}/${day}`;
}

function buildBarcodeRects() {
  const startX = 340;
  const endX = 660;
  const rects = [];
  let x = startX;
  let index = 0;
  while (x < endX) {
    const barW = index % 3 === 0 ? 5 : 2;
    rects.push(`<rect x="${x}" y="565" width="${barW}" height="25" fill="#334155" />`);
    x += barW + (index % 2 === 0 ? 4 : 7);
    index += 1;
  }
  return rects.join('');
}

export function buildVoucherTicketSvg({
  categoryName,
  username,
  password,
  plan = '',
  issuedAt,
}) {
  const safeCategory = escapeXml(requiredString(categoryName, 'category_name'));
  const safeUsername = escapeXml(requiredString(username, 'card_username'));
  const safePassword = escapeXml(requiredString(password, 'card_password'));
  const safePlan = typeof plan === 'string' && plan.trim() !== '' ? escapeXml(plan.trim()) : '';
  const dateStr = escapeXml(formatIssueDate(issuedAt));

  const badge = safePlan
    ? `<rect x="800" y="40" width="150" height="60" rx="16" fill="#0D9488" />
       <text x="875" y="79" text-anchor="middle" fill="#FFFFFF" font-family="sans-serif" font-size="26" font-weight="700">${safePlan}</text>`
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="620" viewBox="0 0 1000 620">
  <defs>
    <clipPath id="cardClip">
      <rect x="20" y="20" width="960" height="580" rx="36" />
    </clipPath>
    <mask id="ticketMask">
      <rect x="0" y="0" width="1000" height="620" fill="#FFFFFF" />
      <circle cx="20" cy="320" r="26" fill="#000000" />
      <circle cx="980" cy="320" r="26" fill="#000000" />
    </mask>
  </defs>
  <g mask="url(#ticketMask)">
    <rect x="20" y="20" width="960" height="580" rx="36" fill="#1E293B" />
    <g clip-path="url(#cardClip)">
      <rect x="20" y="20" width="960" height="110" fill="#2563EB" />
      <text x="500" y="84" text-anchor="middle" fill="#FFFFFF" font-family="sans-serif" font-size="36" font-weight="700" direction="rtl">كارت إنترنت - ${safeCategory}</text>
      ${badge}
    </g>
    <line x1="55" y1="320" x2="945" y2="320" stroke="#475569" stroke-width="3" stroke-dasharray="14 10" />
    <text x="920" y="185" text-anchor="end" fill="#94A3B8" font-family="sans-serif" font-size="24" font-weight="700">اسم المستخدم (Username):</text>
    <rect x="80" y="205" width="840" height="85" rx="18" fill="#0F172A" />
    <text x="500" y="263" text-anchor="middle" fill="#38BDF8" font-family="monospace" font-size="44" font-weight="700" letter-spacing="4">${safeUsername}</text>
    <text x="920" y="375" text-anchor="end" fill="#94A3B8" font-family="sans-serif" font-size="24" font-weight="700">كلمة المرور (Password):</text>
    <rect x="80" y="395" width="840" height="85" rx="18" fill="#0F172A" />
    <text x="500" y="453" text-anchor="middle" fill="#4ADE80" font-family="monospace" font-size="44" letter-spacing="4">${safePassword}</text>
    <text x="500" y="545" text-anchor="middle" fill="#64748B" font-family="sans-serif" font-size="20">اتصل بالشبكة وسجل الدخول • تاريخ الإصدار: ${dateStr}</text>
    ${buildBarcodeRects()}
  </g>
</svg>`;
}

export async function composeCardImageContent({
  message,
  env,
  decryptCardPassword,
  renderPng,
  uploadMedia,
}) {
  if (!message || typeof message !== 'object') throw new Error('message_required');
  if (message.kind !== 'CUSTOMER_IMAGE') throw new Error('card_image_message_required');
  const leaseToken = requiredString(message.lease_token, 'lease_token');
  if (typeof decryptCardPassword !== 'function') throw new Error('card_decryptor_required');
  if (typeof renderPng !== 'function') throw new Error('ticket_png_renderer_required');
  if (typeof uploadMedia !== 'function') throw new Error('media_uploader_required');
  if (!env?.DB?.prepare) throw new Error('database_required');

  const record = await env.DB.prepare(`
    SELECT m.id AS outbound_message_id, m.kind, m.status AS message_status, m.lease_token,
      o.id AS order_id, o.status AS order_status,
      c.status AS card_status, c.username, c.password_ciphertext, c.plan, c.issued_at,
      cat.name AS category_name
    FROM outbound_messages m
    JOIN orders o ON o.id = m.order_id
    JOIN cards c ON c.id = o.card_id
    JOIN categories cat ON cat.id = c.category_id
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

  let password;
  try {
    password = await decryptCardPassword(record.password_ciphertext, env);
  } catch {
    throw new Error('card_password_decryption_failed');
  }

  const svg = buildVoucherTicketSvg({
    categoryName: record.category_name,
    username: record.username,
    password,
    plan: record.plan,
    issuedAt: record.issued_at,
  });
  const pngBytes = await renderPng(svg);
  const uploaded = await uploadMedia({
    bytes: pngBytes,
    mimeType: 'image/png',
    filename: `voucher-${record.order_id}.png`,
  });

  if (typeof uploaded?.mediaId !== 'string' || uploaded.mediaId.trim() === '') {
    throw new Error('media_id_required');
  }

  return {
    id: uploaded.mediaId.trim(),
    caption: `تذكرة كارت إنترنت - ${requiredString(record.category_name, 'category_name')}`,
  };
}
