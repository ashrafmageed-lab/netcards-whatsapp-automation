import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const FORMAT = 'netcards-backup-v1';
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function deriveKey(passphrase, salt) {
  if (typeof passphrase !== 'string' || passphrase.length < 12) {
    throw new Error('backup_passphrase_too_short');
  }
  return crypto.scryptSync(passphrase, salt, KEY_LENGTH, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
}

function createSqliteSnapshot(sourceDbPath, targetSnapshotPath) {
  execFileSync(
    'python3',
    [
      '-c',
      [
        'import sqlite3, sys',
        'src = sqlite3.connect(sys.argv[1])',
        'dst = sqlite3.connect(sys.argv[2])',
        'src.backup(dst)',
        'dst.close()',
        'src.close()',
      ].join('; '),
      sourceDbPath,
      targetSnapshotPath,
    ],
    { stdio: 'pipe' },
  );
}

function readSchemaVersion(dbPath) {
  return execFileSync(
    'python3',
    [
      '-c',
      [
        'import sqlite3, sys',
        'conn = sqlite3.connect(sys.argv[1])',
        "row = conn.execute(\"SELECT value FROM schema_metadata WHERE key='schema_version'\").fetchone()",
        "print(row[0] if row else 'unknown')",
        'conn.close()',
      ].join('; '),
      dbPath,
    ],
    { encoding: 'utf8' },
  ).trim();
}

export function encryptBackup({ dbPath, outPath, manifestPath, passphrase }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netcards-bk-'));
  const snapshotPath = path.join(tmpDir, 'snapshot.sqlite');
  try {
    createSqliteSnapshot(dbPath, snapshotPath);
    const schemaVersion = readSchemaVersion(snapshotPath);
    const plaintext = fs.readFileSync(snapshotPath);
    const plaintextSha256 = sha256Hex(plaintext);

    const salt = crypto.randomBytes(SALT_LENGTH);
    const iv = crypto.randomBytes(IV_LENGTH);
    const key = deriveKey(passphrase, salt);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const aad = Buffer.from(`${FORMAT}:${schemaVersion}:${plaintextSha256}`);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    const envelope = Buffer.concat([salt, iv, authTag, ciphertext]);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, envelope, { mode: 0o600 });

    const manifest = {
      format: FORMAT,
      createdAt: new Date().toISOString(),
      schemaVersion,
      plaintextBytes: plaintext.length,
      plaintextSha256,
      ciphertextBytes: envelope.length,
      ciphertextSha256: sha256Hex(envelope),
    };
    if (manifestPath) {
      fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    }
    return manifest;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function restoreBackup({ backupPath, manifestPath, outDbPath, passphrase }) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.format !== FORMAT) {
    throw new Error('backup_format_unsupported');
  }
  const envelope = fs.readFileSync(backupPath);
  if (sha256Hex(envelope) !== manifest.ciphertextSha256) {
    throw new Error('backup_ciphertext_checksum_mismatch');
  }
  if (envelope.length < SALT_LENGTH + IV_LENGTH + 16) {
    throw new Error('backup_envelope_truncated');
  }

  const salt = envelope.subarray(0, SALT_LENGTH);
  const iv = envelope.subarray(SALT_LENGTH, SALT_LENGTH + IV_LENGTH);
  const authTag = envelope.subarray(SALT_LENGTH + IV_LENGTH, SALT_LENGTH + IV_LENGTH + 16);
  const ciphertext = envelope.subarray(SALT_LENGTH + IV_LENGTH + 16);

  const key = deriveKey(passphrase, salt);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  const aad = Buffer.from(`${FORMAT}:${manifest.schemaVersion}:${manifest.plaintextSha256}`);
  decipher.setAAD(aad);
  decipher.setAuthTag(authTag);

  let plaintext;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('backup_decryption_failed');
  }
  if (sha256Hex(plaintext) !== manifest.plaintextSha256) {
    throw new Error('backup_plaintext_checksum_mismatch');
  }

  fs.mkdirSync(path.dirname(outDbPath), { recursive: true });
  fs.writeFileSync(outDbPath, plaintext, { mode: 0o600 });
  return {
    restoredPath: outDbPath,
    schemaVersion: readSchemaVersion(outDbPath),
    plaintextSha256: manifest.plaintextSha256,
  };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key.startsWith('--')) {
      args[key.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const command = process.argv[2];
  const args = parseArgs(process.argv.slice(3));
  const passphrase = process.env.BACKUP_PASSPHRASE;
  if (!passphrase) {
    console.error('error: BACKUP_PASSPHRASE environment variable is required');
    process.exit(1);
  }
  if (command === 'backup') {
    const manifest = encryptBackup({
      dbPath: args.db,
      outPath: args.out,
      manifestPath: args.manifest,
      passphrase,
    });
    console.log(JSON.stringify(manifest));
  } else if (command === 'restore') {
    const result = restoreBackup({
      backupPath: args.backup,
      manifestPath: args.manifest,
      outDbPath: args.out,
      passphrase,
    });
    console.log(JSON.stringify(result));
  } else {
    console.error('usage: node scripts/backup_restore.mjs <backup|restore> ...');
    process.exit(1);
  }
}
