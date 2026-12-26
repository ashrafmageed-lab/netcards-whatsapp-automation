import test from 'node:test';
import assert from 'node:assert/strict';
import { decryptCardPassword, encryptCardPassword } from '../src/card_cipher.js';

const KEY_1 = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
const KEY_2 = Buffer.from('fedcba9876543210fedcba9876543210').toString('base64');

test('encrypts and decrypts card password with versioned AES-GCM format', async () => {
  const env = { CARD_ENCRYPTION_KEY: KEY_1, CARD_ENCRYPTION_KEY_ID: 'k1' };
  const plaintext = 'secret-card-pass-9876';
  const ciphertext = await encryptCardPassword(plaintext, env, { aad: 'card-1' });

  assert.equal(ciphertext.startsWith('v1:k1:'), true);
  assert.equal(ciphertext.includes(plaintext), false);
  assert.equal(await decryptCardPassword(ciphertext, env, { aad: 'card-1' }), plaintext);
});

test('supports key rotation using key ring without re-encrypting old records', async () => {
  const oldEnv = { CARD_ENCRYPTION_KEY: KEY_1, CARD_ENCRYPTION_KEY_ID: 'k1' };
  const ciphertext = await encryptCardPassword('old-pass', oldEnv);

  const rotatedEnv = {
    CARD_ENCRYPTION_KEY: KEY_2,
    CARD_ENCRYPTION_KEY_ID: 'k2',
    CARD_ENCRYPTION_KEYS: JSON.stringify({ k1: KEY_1, k2: KEY_2 }),
  };
  assert.equal(await decryptCardPassword(ciphertext, rotatedEnv), 'old-pass');

  const newCiphertext = await encryptCardPassword('new-pass', rotatedEnv);
  assert.equal(newCiphertext.startsWith('v1:k2:'), true);
  assert.equal(await decryptCardPassword(newCiphertext, rotatedEnv), 'new-pass');
});

test('fails safely on wrong key, wrong AAD, or malformed ciphertext without leaking plaintext', async () => {
  const env1 = { CARD_ENCRYPTION_KEY: KEY_1, CARD_ENCRYPTION_KEY_ID: 'k1' };
  const env2 = { CARD_ENCRYPTION_KEY: KEY_2, CARD_ENCRYPTION_KEY_ID: 'k1' };
  const ciphertext = await encryptCardPassword('top-secret', env1, { aad: 'order-1' });

  await assert.rejects(
    decryptCardPassword(ciphertext, env2, { aad: 'order-1' }),
    /card_password_decryption_failed/,
  );
  await assert.rejects(
    decryptCardPassword(ciphertext, env1, { aad: 'order-2' }),
    /card_password_decryption_failed/,
  );
  await assert.rejects(
    decryptCardPassword('v0:k1:bad:data', env1),
    /card_ciphertext_format_invalid/,
  );
  await assert.rejects(
    encryptCardPassword('top-secret', { CARD_ENCRYPTION_KEY: Buffer.from('short').toString('base64') }),
    /card_encryption_key_invalid_length/,
  );
});
