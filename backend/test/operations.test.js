import test from 'node:test';
import assert from 'node:assert/strict';
import { operationsDashboardHtml } from '../src/operations_dashboard.js';
import { parseOperationsFilter, parseOperationsLimit } from '../src/operations.js';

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

test('dashboard shell contains no configured secret and points to protected summary API', () => {
  const html = operationsDashboardHtml();
  assert.match(html, /Bearer Secret/);
  assert.match(html, /api\/admin\/operations\/summary/);
  assert.doesNotMatch(html, /ADMIN_API_SECRET\s*=/);
  assert.doesNotMatch(html, /WHATSAPP_ACCESS_TOKEN\s*=/);
});
