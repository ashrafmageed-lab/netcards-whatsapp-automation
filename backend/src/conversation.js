const START_COMMANDS = new Set(['ابدأ', 'ابدا', 'start', 'menu', 'القائمة', 'قائمه']);
const RESET_COMMANDS = new Set(['إلغاء', 'الغاء', 'cancel', 'reset', 'رجوع']);
const PAYMENT_METHODS = new Map([
  ['كاش', 'CASH'],
  ['نقدي', 'CASH'],
  ['cash', 'CASH'],
  ['تحويل', 'BANK_TRANSFER'],
  ['تحويل بنكي', 'BANK_TRANSFER'],
  ['bank transfer', 'BANK_TRANSFER'],
  ['فودافون كاش', 'VODAFONE_CASH'],
  ['vodafone cash', 'VODAFONE_CASH'],
  ['انستا باي', 'INSTAPAY'],
  ['instapay', 'INSTAPAY'],
]);

export const SESSION_STATES = Object.freeze({
  START: 'START',
  SELECT_CATEGORY: 'SELECT_CATEGORY',
  PAYMENT_METHOD: 'PAYMENT_METHOD',
  CONFIRM: 'CONFIRM',
  COMPLETED: 'COMPLETED',
});

export function normalizeText(value) {
  return String(value ?? '').trim().toLocaleLowerCase('ar');
}

export function parsePaymentMethod(value) {
  return PAYMENT_METHODS.get(normalizeText(value)) ?? null;
}

export function isStartCommand(value) {
  return START_COMMANDS.has(normalizeText(value));
}

export function isResetCommand(value) {
  return RESET_COMMANDS.has(normalizeText(value));
}

export function parseCategorySelection(value, categories) {
  const normalized = normalizeText(value);
  const number = Number.parseInt(normalized, 10);
  if (!Number.isInteger(number) || number < 1 || number > categories.length) return null;
  return categories[number - 1] ?? null;
}

export function categoryMenu(categories) {
  if (categories.length === 0) {
    return 'لا توجد فئات متاحة حاليًا. أرسل «ابدأ» للمحاولة مرة أخرى لاحقًا.';
  }
  const lines = categories.map((category, index) => `${index + 1}. ${category.name} — متاح: ${category.available_count}`);
  return `اختر فئة الكارت بإرسال رقمها:\n${lines.join('\n')}`;
}

export function paymentMenu() {
  return 'اختر وسيلة الدفع بإرسال: كاش، تحويل، فودافون كاش، أو إنستا باي. هذه معلومة يصرح بها العميل وليست إثباتًا للدفع.';
}

export function confirmationMessage(category, paymentMethod) {
  return `تم تسجيل اختيارك: ${category.name} — وسيلة الدفع: ${paymentMethod}. سيتم حجز الكارت وصرفه تلقائيًا دون انتظار موافقة الإدارة. اختيار وسيلة الدفع إقرار منك وليس إثباتًا لتحصيل المبلغ.`;
}
