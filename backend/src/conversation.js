const START_COMMANDS = new Set(['ابدا', 'start', 'menu', 'القائمه', 'قائمه']);
const RESET_COMMANDS = new Set(['الغاء', 'cancel', 'reset', 'رجوع']);
const CONFIRM_COMMANDS = new Set(['تاكيد', 'نعم', 'موافق', 'ايوه', 'confirm', 'yes', 'ok']);
const PAYMENT_METHODS = new Map([
  ['كاش', 'CASH'],
  ['نقدي', 'CASH'],
  ['cash', 'CASH'],
  ['تحويل', 'BANK_TRANSFER'],
  ['تحويل بنكي', 'BANK_TRANSFER'],
  ['bank transfer', 'BANK_TRANSFER'],
  ['فودافون كاش', 'VODAFONE_CASH'],
  ['فودافون', 'VODAFONE_CASH'],
  ['vodafone cash', 'VODAFONE_CASH'],
  ['انستا باي', 'INSTAPAY'],
  ['انستاباي', 'INSTAPAY'],
  ['instapay', 'INSTAPAY'],
  ['اخري', 'OTHER'],
  ['وسيله دفع اخري', 'OTHER'],
  ['other', 'OTHER'],
]);

const ARABIC_INDIC_DIGIT_MAP = {
  '٠': '0',
  '١': '1',
  '٢': '2',
  '٣': '3',
  '٤': '4',
  '٥': '5',
  '٦': '6',
  '٧': '7',
  '٨': '8',
  '٩': '9',
  '۰': '0',
  '۱': '1',
  '۲': '2',
  '۳': '3',
  '۴': '4',
  '۵': '5',
  '۶': '6',
  '۷': '7',
  '۸': '8',
  '۹': '9',
};

export const SESSION_STATES = Object.freeze({
  START: 'START',
  SELECT_CATEGORY: 'SELECT_CATEGORY',
  PAYMENT_METHOD: 'PAYMENT_METHOD',
  CONFIRM: 'CONFIRM',
  COMPLETED: 'COMPLETED',
});

export function normalizeText(value) {
  return String(value ?? '')
    .trim()
    .toLocaleLowerCase('ar')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '') // strip Arabic diacritics & tatweel
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[٠-٩۰-۹]/g, (digit) => ARABIC_INDIC_DIGIT_MAP[digit] ?? digit)
    .replace(/\s+/g, ' ');
}

export function parsePaymentMethod(value) {
  const normalized = normalizeText(value);
  if (!normalized) return null;
  return PAYMENT_METHODS.get(normalized) ?? null;
}

export function isStartCommand(value) {
  return START_COMMANDS.has(normalizeText(value));
}

export function isResetCommand(value) {
  return RESET_COMMANDS.has(normalizeText(value));
}

export function isConfirmCommand(value) {
  return CONFIRM_COMMANDS.has(normalizeText(value));
}

export function parseCategorySelection(value, categories) {
  const normalized = normalizeText(value);
  if (!/^\d+$/.test(normalized)) return null;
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
  return 'اختر وسيلة الدفع بإرسال: كاش، تحويل، فودافون كاش، إنستا باي، أو أخرى. هذه معلومة يصرح بها العميل وليست إثباتًا للدفع.';
}

export function confirmationMessage(category, paymentMethod) {
  return `ملخص طلبك:\nالفئة: ${category.name}\nوسيلة الدفع (إقرار العميل): ${paymentMethod}\nأرسل «تأكيد» لإصدار الكارت أو «إلغاء» للرجوع.`;
}

export function orderIssuedMessage(orderId, duplicate = false) {
  if (duplicate) {
    return `تم تسجيل طلبك مسبقًا برقم ${orderId}. يرجى انتظار رسالة بيانات الكارت.`;
  }
  return `تم تأكيد طلبك برقم ${orderId} بنجاح. جارٍ تجهيز وإرسال بيانات الكارت وصورة التذكرة.`;
}
