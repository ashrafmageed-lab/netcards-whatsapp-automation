import test from 'node:test';
import assert from 'node:assert/strict';
import { buildVoucherTicketSvg, composeCardImageContent, escapeXml } from '../src/ticket_image.js';

const imageMessage = {
  id: 'message-img-1',
  kind: 'CUSTOMER_IMAGE',
  recipient_provider_user_id: '201000000000',
  lease_token: 'lease-img-1',
};

function fakeEnv(record, onQuery) {
  return {
    DB: {
      prepare(sql) {
        return {
          bind(...bindings) {
            if (onQuery) onQuery(sql, bindings);
            return { first: async () => record };
          },
        };
      },
    },
  };
}

test('builds escaped SVG voucher ticket preserving NetCards layout elements', () => {
  assert.equal(escapeXml('<a&"b">'), '&lt;a&amp;&quot;b&quot;&gt;');
  const svg = buildVoucherTicketSvg({
    categoryName: 'فئة <اليوم>',
    username: 'user&1',
    password: 'pass"<2>',
    plan: '10GB',
    issuedAt: '2026-12-26T12:00:00.000Z',
  });
  assert.match(svg, /width="1000" height="620"/);
  assert.match(svg, /#1E293B/);
  assert.match(svg, /#2563EB/);
  assert.match(svg, /#0D9488/);
  assert.match(svg, /#38BDF8/);
  assert.match(svg, /#4ADE80/);
  assert.match(svg, /2026\/12\/26/);
  assert.equal(svg.includes('فئة <اليوم>'), false);
  assert.match(svg, /فئة &lt;اليوم&gt;/);
  assert.match(svg, /user&amp;1/);
  assert.match(svg, /pass&quot;&lt;2&gt;/);
});

test('composes voucher image via in-memory decrypt, renderPng, and uploadMedia using matching lease', async () => {
  let capturedSql = '';
  let capturedBindings = [];
  let uploadedArgs = null;
  const ciphertext = 'enc-img-never-leaked';

  const content = await composeCardImageContent({
    message: imageMessage,
    env: fakeEnv({
      outbound_message_id: imageMessage.id,
      kind: 'CUSTOMER_IMAGE',
      message_status: 'PENDING',
      lease_token: imageMessage.lease_token,
      order_id: 'order-img-1',
      order_status: 'ISSUED',
      card_status: 'ISSUED',
      username: 'voucher-u1',
      password_ciphertext: ciphertext,
      plan: '5GB',
      issued_at: '2026-12-26T12:00:00.000Z',
      category_name: 'يومي',
    }, (sql, bindings) => {
      capturedSql = sql;
      capturedBindings = bindings;
    }),
    decryptCardPassword: async (value) => {
      assert.equal(value, ciphertext);
      return 'plain-voucher-pass';
    },
    renderPng: async (svg) => {
      assert.match(svg, /plain-voucher-pass/);
      return new Uint8Array([137, 80, 78, 71]);
    },
    uploadMedia: async (args) => {
      uploadedArgs = args;
      return { mediaId: 'media-uploaded-1' };
    },
  });

  assert.match(capturedSql, /m\.lease_token\s*=\s*\?/);
  assert.deepEqual(capturedBindings, [imageMessage.id, imageMessage.lease_token]);
  assert.equal(uploadedArgs.mimeType, 'image/png');
  assert.equal(uploadedArgs.filename, 'voucher-order-img-1.png');
  assert.deepEqual(content, {
    id: 'media-uploaded-1',
    caption: 'تذكرة كارت إنترنت - يومي',
  });
  assert.equal(JSON.stringify(content).includes(ciphertext), false);
});

test('rejects wrong kind, missing lease, or non-ready state for image composer', async () => {
  await assert.rejects(
    composeCardImageContent({
      message: { ...imageMessage, kind: 'CUSTOMER_TEXT' },
      env: fakeEnv(null),
      decryptCardPassword: async () => 'p',
      renderPng: async () => new Uint8Array(),
      uploadMedia: async () => ({ mediaId: 'm' }),
    }),
    /card_image_message_required/,
  );

  await assert.rejects(
    composeCardImageContent({
      message: imageMessage,
      env: fakeEnv({
        outbound_message_id: imageMessage.id,
        message_status: 'PENDING',
        lease_token: 'other-lease',
        order_status: 'ISSUED',
        card_status: 'ISSUED',
        password_ciphertext: 'enc',
      }),
      decryptCardPassword: async () => 'p',
      renderPng: async () => new Uint8Array(),
      uploadMedia: async () => ({ mediaId: 'm' }),
    }),
    /card_delivery_lease_mismatch/,
  );
});
