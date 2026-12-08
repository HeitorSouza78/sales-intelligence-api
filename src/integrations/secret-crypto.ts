import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from 'node:crypto';

export const ENCRYPTED_SECRET_PREFIX = 'enc:v1:';
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;
const KEY_LENGTH_BYTES = 32;

export function parseEncryptionKey(rawKey: string | undefined): Buffer {
  const trimmed = rawKey?.trim();
  if (!trimmed) {
    throw new Error(
      'WEBHOOK_ENCRYPTION_KEY não configurada. Defina uma chave de 32 bytes em hex (64 caracteres) ou base64.',
    );
  }

  let keyBuffer: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    keyBuffer = Buffer.from(trimmed, 'hex');
  } else {
    keyBuffer = Buffer.from(trimmed, 'base64');
  }

  if (keyBuffer.length !== KEY_LENGTH_BYTES) {
    throw new Error(
      'WEBHOOK_ENCRYPTION_KEY inválida. A chave deve decodificar para exatamente 32 bytes (AES-256).',
    );
  }

  return keyBuffer;
}

export function isEncryptedWebhookSecret(storedValue: string): boolean {
  return storedValue.startsWith(ENCRYPTED_SECRET_PREFIX);
}

export function encryptWebhookSecret(plaintext: string, key: Buffer): string {
  if (key.length !== KEY_LENGTH_BYTES) {
    throw new Error('Chave AES-256 deve ter exatamente 32 bytes.');
  }

  const iv = randomBytes(IV_LENGTH_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH_BYTES,
  });

  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return `${ENCRYPTED_SECRET_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptWebhookSecret(storedValue: string, key: Buffer): string {
  // Compatibilidade retroativa: registros legados sem prefixo enc:v1: são retornados como texto puro.
  if (!isEncryptedWebhookSecret(storedValue)) {
    return storedValue;
  }

  if (key.length !== KEY_LENGTH_BYTES) {
    throw new Error('Chave AES-256 deve ter exatamente 32 bytes.');
  }

  const payload = storedValue.slice(ENCRYPTED_SECRET_PREFIX.length);
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Formato de secret criptografado inválido.');
  }

  const [ivHex, authTagHex, cipherHex] = parts;
  if (
    !/^[0-9a-fA-F]+$/.test(ivHex) ||
    !/^[0-9a-fA-F]+$/.test(authTagHex) ||
    !/^[0-9a-fA-F]+$/.test(cipherHex)
  ) {
    throw new Error('Payload hexadecimal de secret criptografado inválido.');
  }

  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const ciphertext = Buffer.from(cipherHex, 'hex');

  if (iv.length !== IV_LENGTH_BYTES || authTag.length !== AUTH_TAG_LENGTH_BYTES) {
    throw new Error('Tamanho de IV ou authTag inválido no secret criptografado.');
  }

  const decipher = createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH_BYTES,
  });
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);

  return decrypted.toString('utf8');
}

export function signWebhookPayload(
  secret: string,
  timestamp: number,
  rawBody: string,
): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  return `sha256=${digest}`;
}
