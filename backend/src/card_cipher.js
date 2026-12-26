const CIPHER_VERSION = 'v1';
const DEFAULT_KEY_ID = 'k1';
const IV_LENGTH_BYTES = 12;
const KEY_LENGTH_BYTES = 32;

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function fromBase64(value, errorCode) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(errorCode);
  }
  try {
    const binary = atob(value.trim());
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    throw new Error(errorCode);
  }
}

async function importAesKey(rawBase64Key) {
  const keyBytes = fromBase64(rawBase64Key, 'card_encryption_key_invalid');
  if (keyBytes.length !== KEY_LENGTH_BYTES) {
    throw new Error('card_encryption_key_invalid_length');
  }
  return crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function resolveKeyFromEnv(env, keyId, keyRing) {
  if (keyRing && typeof keyRing === 'object' && keyRing[keyId]) {
    return keyRing[keyId];
  }
  if (env?.CARD_ENCRYPTION_KEYS && typeof env.CARD_ENCRYPTION_KEYS === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(env.CARD_ENCRYPTION_KEYS);
    } catch {
      throw new Error('card_encryption_keys_invalid');
    }
    if (parsed && typeof parsed === 'object' && typeof parsed[keyId] === 'string') {
      return parsed[keyId];
    }
  }
  const activeKeyId = env?.CARD_ENCRYPTION_KEY_ID || DEFAULT_KEY_ID;
  if (keyId === activeKeyId && typeof env?.CARD_ENCRYPTION_KEY === 'string' && env.CARD_ENCRYPTION_KEY.trim() !== '') {
    return env.CARD_ENCRYPTION_KEY;
  }
  throw new Error('card_encryption_key_not_found');
}

function buildAad(context) {
  if (!context) return undefined;
  return new TextEncoder().encode(String(context));
}

export async function encryptCardPassword(plaintext, env, options = {}) {
  if (typeof plaintext !== 'string' || plaintext.trim() === '') {
    throw new Error('card_password_required');
  }
  const keyId = options.keyId || env?.CARD_ENCRYPTION_KEY_ID || DEFAULT_KEY_ID;
  if (typeof keyId !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(keyId)) {
    throw new Error('card_encryption_key_id_invalid');
  }
  const rawKey = resolveKeyFromEnv(env, keyId, options.keyRing);
  const cryptoKey = await importAesKey(rawKey);
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH_BYTES));
  const algorithm = { name: 'AES-GCM', iv };
  const aad = buildAad(options.aad);
  if (aad) algorithm.additionalData = aad;

  const encrypted = await crypto.subtle.encrypt(
    algorithm,
    cryptoKey,
    new TextEncoder().encode(plaintext),
  );
  return `${CIPHER_VERSION}:${keyId}:${toBase64(iv)}:${toBase64(new Uint8Array(encrypted))}`;
}

export async function decryptCardPassword(ciphertext, env, options = {}) {
  if (typeof ciphertext !== 'string' || ciphertext.trim() === '') {
    throw new Error('card_ciphertext_required');
  }
  const parts = ciphertext.trim().split(':');
  if (parts.length !== 4 || parts[0] !== CIPHER_VERSION) {
    throw new Error('card_ciphertext_format_invalid');
  }
  const [, keyId, ivPart, payloadPart] = parts;
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(keyId)) {
    throw new Error('card_ciphertext_format_invalid');
  }
  const rawKey = resolveKeyFromEnv(env, keyId, options.keyRing);
  const cryptoKey = await importAesKey(rawKey);
  const iv = fromBase64(ivPart, 'card_ciphertext_format_invalid');
  if (iv.length !== IV_LENGTH_BYTES) {
    throw new Error('card_ciphertext_format_invalid');
  }
  const encryptedBytes = fromBase64(payloadPart, 'card_ciphertext_format_invalid');
  const algorithm = { name: 'AES-GCM', iv };
  const aad = buildAad(options.aad);
  if (aad) algorithm.additionalData = aad;

  let decrypted;
  try {
    decrypted = await crypto.subtle.decrypt(algorithm, cryptoKey, encryptedBytes);
  } catch {
    throw new Error('card_password_decryption_failed');
  }
  return new TextDecoder().decode(decrypted);
}

export { CIPHER_VERSION, DEFAULT_KEY_ID, IV_LENGTH_BYTES, KEY_LENGTH_BYTES };
