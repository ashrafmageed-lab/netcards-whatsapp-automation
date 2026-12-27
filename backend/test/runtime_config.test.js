import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertProductionSafeConfig,
  loadRuntimeConfig,
  publicRuntimeConfig,
} from '../src/runtime_config.js';

const baseSecrets = {
  ADMIN_API_SECRET: 'admin-secret-test',
  WHATSAPP_APP_SECRET: 'app-secret-test',
  WHATSAPP_VERIFY_TOKEN: 'verify-token-test',
  WHATSAPP_PHONE_NUMBER_ID: 'phone-number-id-test',
  WHATSAPP_ACCESS_TOKEN: 'access-token-test',
};

test('explicit development config defaults to disabled sending and allows unsigned local webhooks', () => {
  const config = loadRuntimeConfig({ APP_ENV: 'development', ALLOW_UNSIGNED_WEBHOOKS: 'true' });
  assert.equal(config.environment, 'development');
  assert.equal(config.sendEnabled, false);
  assert.equal(config.allowUnsignedWebhooks, true);
  assert.equal(config.secrets.accessToken, null);
});

test('staging requires administrative and webhook secrets', () => {
  assert.throws(
    () => loadRuntimeConfig({ APP_ENV: 'staging' }),
    /admin_api_secret_required/,
  );
  assert.throws(
    () => loadRuntimeConfig({ APP_ENV: 'staging', ADMIN_API_SECRET: 'admin' }),
    /whatsapp_app_secret_required/,
  );
});

test('production rejects unsigned webhooks', () => {
  assert.throws(
    () => loadRuntimeConfig({
      APP_ENV: 'production',
      ALLOW_UNSIGNED_WEBHOOKS: 'true',
      ...baseSecrets,
    }),
    /unsigned_webhooks_forbidden_outside_development/,
  );
});

test('staging and production require send credentials only when sending is enabled', () => {
  const config = loadRuntimeConfig({ APP_ENV: 'staging', ...baseSecrets });
  assert.equal(config.sendEnabled, false);
  assert.doesNotThrow(() => loadRuntimeConfig({
    APP_ENV: 'staging',
    WHATSAPP_SEND_ENABLED: 'true',
    ...baseSecrets,
  }));

  const missingToken = { APP_ENV: 'production', WHATSAPP_SEND_ENABLED: 'true', ...baseSecrets };
  delete missingToken.WHATSAPP_ACCESS_TOKEN;
  assert.throws(() => loadRuntimeConfig(missingToken), /whatsapp_access_token_required/);
});

test('rejects invalid environment and Graph API version', () => {
  assert.throws(() => loadRuntimeConfig({ APP_ENV: 'test' }), /invalid_app_env/);
  assert.throws(() => loadRuntimeConfig({ WHATSAPP_GRAPH_VERSION: 'latest' }), /invalid_whatsapp_graph_version/);
});

test('public configuration is redacted and contains no secret values', () => {
  const config = loadRuntimeConfig({ APP_ENV: 'staging', ...baseSecrets });
  const publicConfig = publicRuntimeConfig(config);
  const serialized = JSON.stringify(publicConfig);
  assert.equal(publicConfig.configured.accessToken, true);
  assert.equal(serialized.includes(baseSecrets.WHATSAPP_ACCESS_TOKEN), false);
  assert.equal(serialized.includes(baseSecrets.ADMIN_API_SECRET), false);
  assert.equal(publicConfig.graphVersion, 'v25.0');
});

test('production safety assertion requires the mandatory secret set', () => {
  const config = loadRuntimeConfig({ APP_ENV: 'production', ...baseSecrets });
  assert.equal(assertProductionSafeConfig(config), true);

  const incomplete = { ...config, secrets: { ...config.secrets, verifyToken: null } };
  assert.throws(() => assertProductionSafeConfig(incomplete), /production_secrets_incomplete/);
});
