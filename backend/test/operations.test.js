import test from 'node:test';
import assert from 'node:assert/strict';
import { operationsDashboardHtml } from '../src/operations_dashboard.js';
import {
  parseOperationsFilter,
  parseOperationsLimit,
  requeueDeadLetterMessage,
} from '../src/operations.js';

test('operations limit is bounded and invalid values use a safe default', () => {
  assert.equal(parseOperationsLimit('10'), 10);
  assert.equal(parseOperationsLimit('1000'), 100);
  assert.equal(parseOperationsLimit('bad'), 20);
  assert.equal(parseOperationsLimit('-1'), 20);
});

test('operations filters accept only known status and message kinds', () => {
  assert.equal(parseOperationsFilter('FAILED', new Set(['FAILED', 'SENT'])), 'FAILED');
  assert.equal(parseOperationsFilter('UNKNOWN', new Set(['FAILED', 'SENT'])), null);
  assert.equal(parseOperationsFilter(null, new Set(['FAILED'])), null);
});

test('dashboard shell contains no configured secret and wires filters, attempts, and manual retry', () => {
  const html = operationsDashboardHtml();
  assert.match(html, /Bearer Secret/);
  assert.match(html, /api\/admin\/operations\/summary/);
  assert.match(html, /api\/admin\/operations\/messages/);
  assert.match(html, /api\/admin\/operations\/attempts/);
  assert.match(html, /api\/admin\/operations\/messages\/retry/);
  assert.match(html, /Dead-letter/);
  assert.doesNotMatch(html, /ADMIN_API_SECRET\s*=/);
  assert.doesNotMatch(html, /WHATSAPP_ACCESS_TOKEN\s*=/);
});

test('requeueDeadLetterMessage validates input, enforces dead-letter guard, and audits manual retry', async () => {
  assert.deepEqual(await requeueDeadLetterMessage({}, {}), {
    kind: 'invalid',
    error: 'invalid_outbound_message_id',
  });

  let batchStatements = [];
  const okEnv = {
    DB: {
      prepare(sql) {
        return { sql, bind() { return { sql }; } };
      },
      async batch(statements) {
        batchStatements = statements;
        return [{ meta: { changes: 1 } }, { meta: { changes: 1 } }];
      },
    },
  };
  const requeued = await requeueDeadLetterMessage(
    { outboundMessageId: 'msg-dead-1', extraAttempts: 2 },
    okEnv,
    '2026-12-26T12:00:00.000Z',
  );
  assert.deepEqual(requeued, { kind: 'requeued', outboundMessageId: 'msg-dead-1', extraAttempts: 2 });
  assert.match(batchStatements[0].sql, /dead_lettered_at IS NOT NULL/);
  assert.match(batchStatements[1].sql, /OUTBOUND_MANUAL_RETRY/);

  const refusedEnv = {
    DB: {
      prepare(sql) { return { sql, bind() { return { sql }; } }; },
      async batch() { return [{ meta: { changes: 0 } }, { meta: { changes: 0 } }]; },
    },
  };
  assert.deepEqual(
    await requeueDeadLetterMessage({ outboundMessageId: 'msg-sent' }, refusedEnv),
    { kind: 'not_retryable' },
  );
});
