const DEFAULT_GRAPH_VERSION = 'v25.0';
const ENVIRONMENTS = new Set(['development', 'staging', 'production']);
const GRAPH_VERSION_PATTERN = /^v\d+\.\d+$/;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function requireValue(env, key) {
  if (!isNonEmptyString(env[key])) throw new Error(`${key.toLowerCase()}_required`);
  return env[key].trim();
}

function optionalValue(env, key) {
  return isNonEmptyString(env[key]) ? env[key].trim() : null;
}

function resolveEnvironment(env) {
  const value = env.APP_ENV ?? 'development';
  if (!ENVIRONMENTS.has(value)) throw new Error('invalid_app_env');
  return value;
}

function resolveBoolean(value) {
  return value === 'true';
}

export function loadRuntimeConfig(env = {}) {
  const environment = resolveEnvironment(env);
  const sendEnabled = resolveBoolean(env.WHATSAPP_SEND_ENABLED);
  const allowUnsignedWebhooks = resolveBoolean(env.ALLOW_UNSIGNED_WEBHOOKS);
  const graphVersion = env.WHATSAPP_GRAPH_VERSION || DEFAULT_GRAPH_VERSION;
  if (!GRAPH_VERSION_PATTERN.test(graphVersion)) throw new Error('invalid_whatsapp_graph_version');
  if (environment !== 'development' && allowUnsignedWebhooks) {
    throw new Error('unsigned_webhooks_forbidden_outside_development');
  }

  const adminApiSecret = optionalValue(env, 'ADMIN_API_SECRET');
  const appSecret = optionalValue(env, 'WHATSAPP_APP_SECRET');
  const verifyToken = optionalValue(env, 'WHATSAPP_VERIFY_TOKEN');
  const phoneNumberId = optionalValue(env, 'WHATSAPP_PHONE_NUMBER_ID');
  const accessToken = optionalValue(env, 'WHATSAPP_ACCESS_TOKEN');

  if (environment !== 'development') {
    if (!adminApiSecret) throw new Error('admin_api_secret_required');
    if (!appSecret) throw new Error('whatsapp_app_secret_required');
    if (!verifyToken) throw new Error('whatsapp_verify_token_required');
  }
  if (sendEnabled) {
    if (!phoneNumberId) throw new Error('whatsapp_phone_number_id_required');
    if (!accessToken) throw new Error('whatsapp_access_token_required');
  }

  return {
    environment,
    sendEnabled,
    allowUnsignedWebhooks,
    graphVersion,
    secrets: {
      adminApiSecret,
      appSecret,
      verifyToken,
      phoneNumberId,
      accessToken,
    },
  };
}

export function publicRuntimeConfig(config) {
  if (!config || typeof config !== 'object') throw new Error('runtime_config_required');
  return {
    environment: config.environment,
    sendEnabled: config.sendEnabled === true,
    allowUnsignedWebhooks: config.allowUnsignedWebhooks === true,
    graphVersion: config.graphVersion,
    configured: {
      adminApiSecret: Boolean(config.secrets?.adminApiSecret),
      appSecret: Boolean(config.secrets?.appSecret),
      verifyToken: Boolean(config.secrets?.verifyToken),
      phoneNumberId: Boolean(config.secrets?.phoneNumberId),
      accessToken: Boolean(config.secrets?.accessToken),
    },
  };
}

export function assertProductionSafeConfig(config) {
  if (config?.environment !== 'production') return true;
  if (config.allowUnsignedWebhooks) throw new Error('unsigned_webhooks_forbidden_in_production');
  if (!config.secrets?.adminApiSecret || !config.secrets?.appSecret || !config.secrets?.verifyToken) {
    throw new Error('production_secrets_incomplete');
  }
  return true;
}

export { DEFAULT_GRAPH_VERSION, ENVIRONMENTS };
