import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SESSION_STATES,
  categoryMenu,
  isResetCommand,
  isStartCommand,
  parseCategorySelection,
  parsePaymentMethod,
} from '../src/conversation.js';

const categories = [
  { id: 'daily', name: 'يومي', available_count: 3 },
  { id: 'monthly', name: 'شهري', available_count: 1 },
];

test('recognizes Arabic and English start/reset commands', () => {
  assert.equal(isStartCommand(' ابدأ '), true);
  assert.equal(isStartCommand('START'), true);
  assert.equal(isResetCommand('إلغاء'), true);
  assert.equal(isResetCommand('unknown'), false);
});

test('selects a category by one-based menu position only', () => {
  assert.equal(parseCategorySelection('1', categories).id, 'daily');
  assert.equal(parseCategorySelection('٢', categories), null);
  assert.equal(parseCategorySelection('3', categories), null);
});

test('parses supported payment declarations without treating them as payment proof', () => {
  assert.equal(parsePaymentMethod('كاش'), 'CASH');
  assert.equal(parsePaymentMethod('Vodafone Cash'), 'VODAFONE_CASH');
  assert.equal(parsePaymentMethod('بطاقة'), null);
});

test('renders available categories and preserves the phase-two state vocabulary', () => {
  assert.match(categoryMenu(categories), /1\. يومي/);
  assert.match(categoryMenu(categories), /متاح: 3/);
  assert.equal(SESSION_STATES.SELECT_CATEGORY, 'SELECT_CATEGORY');
  assert.equal(SESSION_STATES.CONFIRM, 'CONFIRM');
});
