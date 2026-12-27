import test from 'node:test';
import assert from 'node:assert/strict';
import { decryptCardPassword, encryptCardPassword } from '../src/card_cipher.js';

const KEY_1 = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
const KEY_2 = Buffer.from('fedcba9876543210fedcba9876543210').toString('base64');

test('encrypts and decrypts a card password with mandatory card-bound AES-GCM AAD', async () => {
  const env = { CARD_ENCRYPTION_KEY: KEY_1, CARD_ENCRYPTION_KEY_ID: 'k1' };
  const plaintext = 'secret-card-pass-9876';
  const ciphertext = await encryptCardPassword(plaintext, env, { cardId: 'card-1' });

  assert.equal(ciphertext.startsWith('v1:k1:'), true);
  assert.equal(ciphertext.includes(plaintext), false);
  assert.equal(await decryptCardPassword(ciphertext, env, { cardId: 'card-1' }), plaintext);
  await assert.rejects(
    decryptCardPassword(ciphertext, env, { cardId: 'card-2' }),
    /card_password_decryption_failed/,
  );
});

test('requires card identity on both encryption and decryption', async () => {
  const env = { CARD_ENCRYPTION_KEY: KEY_1, CARD_ENCRYPTION_KEY_ID: 'k1' };
  await assert.rejects(encryptCardPassword('password', env), /card_id_required_for_encryption/);
  const ciphertext = await encryptCardPassword('password', env, { cardId: 'card-1' });
  await assert.rejects(decryptCardPassword(ciphertext, env), /card_id_required_for_encryption/);
});

test('supports key rotation while retaining the original card identity binding', async () => {
  const oldEnv = { CARD_ENCRYPTION_KEY: KEY_1, CARD_ENCRYPTION_KEY_ID: 'k1' };
  const ciphertext = await encryptCardPassword('old-pass', oldEnv, { cardId: 'card-9' });
  const rotatedEnv = {
    CARD_ENCRYPTION_KEY: KEY_2,
    CARD_ENCRYPTION_KEY_ID: 'k2',
    CARD_ENCRYPTION_KEYS: JSON.stringify({ k1: KEY_1, k2: KEY_2 }),
  };

  assert.equal(await decryptCardPassword(ciphertext, rotatedEnv, { cardId: 'card-9' }), 'old-pass');
  const newCiphertext = await encryptCardPassword('new-pass', rotatedEnv, { cardId: 'card-9' });
  assert.equal(newCiphertext.startsWith('v1:k2:'), true);
  assert.equal(await decryptCardPassword(newCiphertext, rotatedEnv, { cardId: 'card-9' }), 'new-pass');
});

test('fails safely on wrong key or malformed ciphertext without leaking plaintext', async () => {
  const env1 = { CARD_ENCRYPTION_KEY: KEY_1, CARD_ENCRYPTION_KEY_ID: 'k1' };
  const env2 = { CARD_ENCRYPTION_KEY: KEY_2, CARD_ENCRYPTION_KEY_ID: 'k1' };
  const ciphertext = await encryptCardPassword('top-secret', env1, { cardId: 'card-1' });

  await assert.rejects(
    decryptCardPassword(ciphertext, env2, { cardId: 'card-1' }),
    /card_password_decryption_failed/,
  );
  await assert.rejects(
    decryptCardPassword('v0:k1:bad:data', env1, { cardId: 'card-1' }),
    /card_ciphertext_format_invalid/,
  );
  await assert.rejects(
    encryptCardPassword('top-secret', { CARD_ENCRYPTION_KEY: Buffer.from('short').toString('base64') }, { cardId: 'card-1' }),
    /card_encryption_key_invalid_length/,
  );
});
