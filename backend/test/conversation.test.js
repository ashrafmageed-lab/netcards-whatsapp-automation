import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SESSION_STATES,
  categoryMenu,
  confirmationMessage,
  isConfirmCommand,
  isResetCommand,
  isStartCommand,
  normalizeText,
  orderIssuedMessage,
  parseCategorySelection,
  parsePaymentMethod,
} from '../src/conversation.js';

const categories = [
  { id: 'daily', name: 'يومي', available_count: 3 },
  { id: 'monthly', name: 'شهري', available_count: 1 },
];

test('recognizes Arabic and English start, reset, and confirm commands', () => {
  assert.equal(isStartCommand(' ابدأ '), true);
  assert.equal(isStartCommand('ابدا'), true);
  assert.equal(isStartCommand('START'), true);
  assert.equal(isResetCommand('إلغاء'), true);
  assert.equal(isResetCommand('الغاء'), true);
  assert.equal(isResetCommand('unknown'), false);
  assert.equal(isConfirmCommand('تأكيد'), true);
  assert.equal(isConfirmCommand('تاكيد'), true);
  assert.equal(isConfirmCommand('YES'), true);
  assert.equal(isConfirmCommand('لا'), false);
});

test('normalizes Arabic hamza, diacritics, extra whitespace, and digits', () => {
  assert.equal(normalizeText('  إنْسْتَا   بَاي  '), 'انستا باي');
  assert.equal(normalizeText('١٢٣'), '123');
});

test('selects a category by strict one-based menu position including Arabic digits', () => {
  assert.equal(parseCategorySelection('1', categories).id, 'daily');
  assert.equal(parseCategorySelection('٢', categories).id, 'monthly');
  assert.equal(parseCategorySelection('1abc', categories), null);
  assert.equal(parseCategorySelection('0', categories), null);
  assert.equal(parseCategorySelection('3', categories), null);
});

test('parses supported payment declarations including InstaPay with hamza and OTHER', () => {
  assert.equal(parsePaymentMethod('كاش'), 'CASH');
  assert.equal(parsePaymentMethod('Vodafone Cash'), 'VODAFONE_CASH');
  assert.equal(parsePaymentMethod('إنستا باي'), 'INSTAPAY');
  assert.equal(parsePaymentMethod('انستا باي'), 'INSTAPAY');
  assert.equal(parsePaymentMethod('إنستاباي'), 'INSTAPAY');
  assert.equal(parsePaymentMethod('أخرى'), 'OTHER');
  assert.equal(parsePaymentMethod('وسيلة دفع أخرى'), 'OTHER');
  assert.equal(parsePaymentMethod('بطاقة'), null);
});

test('renders available categories, confirmation prompt, and issued message', () => {
  assert.match(categoryMenu(categories), /1\. يومي/);
  assert.match(categoryMenu(categories), /متاح: 3/);
  assert.match(confirmationMessage(categories[0], 'INSTAPAY'), /تأكيد/);
  assert.match(orderIssuedMessage('order-1', false), /order-1/);
  assert.match(orderIssuedMessage('order-1', true), /مسبقًا/);
  assert.equal(SESSION_STATES.SELECT_CATEGORY, 'SELECT_CATEGORY');
  assert.equal(SESSION_STATES.CONFIRM, 'CONFIRM');
});
