import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decryptWebhookSecret,
  ENCRYPTED_SECRET_PREFIX,
  encryptWebhookSecret,
  isEncryptedWebhookSecret,
  parseEncryptionKey,
} from './secret-crypto.js';

describe('secret-crypto (AES-256-GCM)', () => {
  const hexKey = '0123456789abcdef'.repeat(4); // 64 hex chars = 32 bytes
  const key = parseEncryptionKey(hexKey);

  it('aceita chave de 32 bytes em hex ou base64 e rejeita ausente/inválida', () => {
    const b64Key = randomBytes(32).toString('base64');
    expect(parseEncryptionKey(hexKey)).toHaveLength(32);
    expect(parseEncryptionKey(b64Key)).toHaveLength(32);

    expect(() => parseEncryptionKey(undefined)).toThrow(
      /WEBHOOK_ENCRYPTION_KEY/,
    );
    expect(() => parseEncryptionKey('')).toThrow(/WEBHOOK_ENCRYPTION_KEY/);
    expect(() => parseEncryptionKey('too-short')).toThrow(
      /WEBHOOK_ENCRYPTION_KEY/,
    );
  });

  it('criptografa e descriptografa corretamente com prefixo enc:v1: e IV único', () => {
    const plaintext = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const enc1 = encryptWebhookSecret(plaintext, key);
    const enc2 = encryptWebhookSecret(plaintext, key);

    expect(enc1.startsWith(ENCRYPTED_SECRET_PREFIX)).toBe(true);
    expect(isEncryptedWebhookSecret(enc1)).toBe(true);
    expect(enc1).not.toBe(enc2); // IV aleatório por chamada
    expect(enc1).not.toContain(plaintext);

    expect(decryptWebhookSecret(enc1, key)).toBe(plaintext);
    expect(decryptWebhookSecret(enc2, key)).toBe(plaintext);
  });

  it('detecta adulteração do ciphertext ou authTag (GCM integrity check)', () => {
    const encrypted = encryptWebhookSecret('super-secret-value', key);
    const body = encrypted.slice(ENCRYPTED_SECRET_PREFIX.length);
    const [ivHex, authTagHex, cipherHex] = body.split(':');

    // Altera 1 byte do ciphertext
    const flippedByte = (Number.parseInt(cipherHex.slice(0, 2), 16) ^ 0xff)
      .toString(16)
      .padStart(2, '0');
    const tamperedCipher = `${ENCRYPTED_SECRET_PREFIX}${ivHex}:${authTagHex}:${flippedByte}${cipherHex.slice(2)}`;

    expect(() => decryptWebhookSecret(tamperedCipher, key)).toThrow();

    // Altera authTag
    const flippedTag = (Number.parseInt(authTagHex.slice(0, 2), 16) ^ 0xff)
      .toString(16)
      .padStart(2, '0');
    const tamperedTag = `${ENCRYPTED_SECRET_PREFIX}${ivHex}:${flippedTag}${authTagHex.slice(2)}:${cipherHex}`;

    expect(() => decryptWebhookSecret(tamperedTag, key)).toThrow();
  });

  it('mantém compatibilidade retroativa com secrets legados em texto puro', () => {
    const legacySecret = 'legacy-plaintext-hmac-secret-1234';
    expect(isEncryptedWebhookSecret(legacySecret)).toBe(false);
    expect(decryptWebhookSecret(legacySecret, key)).toBe(legacySecret);
  });
});
