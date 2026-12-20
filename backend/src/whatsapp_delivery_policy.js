const CUSTOMER_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
const TEMPLATE_NAME_PATTERN = /^[a-z0-9_]{1,512}$/;
const LANGUAGE_CODE_PATTERN = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;

function requiredString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${name}_required`);
  return value.trim();
}

function parseTimestamp(value, name) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new Error(`${name}_invalid`);
  return timestamp;
}

function validateTemplateName(value) {
  const name = requiredString(value, 'template_name');
  if (!TEMPLATE_NAME_PATTERN.test(name)) throw new Error('template_name_invalid');
  return name;
}

function validateLanguageCode(value) {
  const languageCode = requiredString(value, 'template_language_code');
  if (!LANGUAGE_CODE_PATTERN.test(languageCode)) throw new Error('template_language_code_invalid');
  return languageCode;
}

export function resolveWhatsAppDeliveryMode({
  lastCustomerActivityAt,
  now = new Date().toISOString(),
  templateName,
  languageCode = 'ar',
}) {
  const activityMs = parseTimestamp(lastCustomerActivityAt, 'last_customer_activity_at');
  const nowMs = parseTimestamp(now, 'now');
  if (activityMs > nowMs) throw new Error('customer_activity_in_future');
  const expiresAt = new Date(activityMs + CUSTOMER_SERVICE_WINDOW_MS).toISOString();
  if ((nowMs - activityMs) < CUSTOMER_SERVICE_WINDOW_MS) {
    return { mode: 'service', expiresAt };
  }
  return {
    mode: 'template',
    expiresAt,
    templateName: validateTemplateName(templateName),
    languageCode: validateLanguageCode(languageCode),
  };
}

export function buildTemplatePayload({
  recipient,
  templateName,
  languageCode = 'ar',
  bodyParameters = [],
}) {
  const to = requiredString(recipient, 'recipient');
  const name = validateTemplateName(templateName);
  const language = validateLanguageCode(languageCode);
  if (!Array.isArray(bodyParameters)) throw new Error('template_body_parameters_must_be_array');
  const parameters = bodyParameters.map((value, index) => ({
    type: 'text',
    text: requiredString(value, `template_body_parameter_${index}`),
  }));
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    template: {
      name,
      language: { code: language },
    },
  };
  if (parameters.length > 0) {
    payload.template.components = [{ type: 'body', parameters }];
  }
  return payload;
}

export { CUSTOMER_SERVICE_WINDOW_MS };
