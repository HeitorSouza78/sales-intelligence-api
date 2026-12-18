import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';

const MAX_REPLAY_WINDOW_SECONDS = 300; // 5 minutos

/**
 * Autentica chamadas server-to-server da AWS Lambda usando HMAC-SHA256 com proteção anti-replay.
 *
 * Formato assinado: `${timestamp}.${rawBody}`
 * Headers obrigatórios:
 *   - `x-webhook-timestamp`: Unix timestamp em segundos (janela máxima ±300s)
 *   - `x-webhook-signature`: HMAC-SHA256 em hex minúsculo/maiúsculo
 *
 * Modo de transição opcional:
 *   Se `ALLOW_LEGACY_UNSIGNED_TIMESTAMP_WEBHOOK === 'true'` (default `false`),
 *   aceita o header legado `x-webhook-secret` com comparação em tempo constante.
 */
@Injectable()
export class WebhookSecretGuard implements CanActivate {
  private readonly webhookSecret: string;
  private readonly expectedLegacyHash: Buffer;
  private readonly allowLegacyUnsignedTimestamp: boolean;

  constructor(config: ConfigService) {
    this.webhookSecret = config.getOrThrow<string>('AWS_WEBHOOK_SECRET');
    this.expectedLegacyHash = this.sha256(this.webhookSecret);
    this.allowLegacyUnsignedTimestamp =
      (
        config.get<string>('ALLOW_LEGACY_UNSIGNED_TIMESTAMP_WEBHOOK') ?? 'false'
      )
        .trim()
        .toLowerCase() === 'true';
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<RawBodyRequest<Request>>();

    const timestampHeader = request.header('x-webhook-timestamp')?.trim();
    const signatureHeader = request.header('x-webhook-signature')?.trim();

    if (timestampHeader || signatureHeader) {
      if (!timestampHeader || !signatureHeader) {
        throw new UnauthorizedException(
          'Missing webhook timestamp or signature header',
        );
      }

      if (!/^\d+$/.test(timestampHeader)) {
        throw new UnauthorizedException('Invalid webhook timestamp');
      }

      const timestampSec = Number(timestampHeader);
      const nowSec = Math.floor(Date.now() / 1000);
      if (
        !Number.isFinite(timestampSec) ||
        Math.abs(nowSec - timestampSec) > MAX_REPLAY_WINDOW_SECONDS
      ) {
        throw new UnauthorizedException(
          'Webhook timestamp outside allowed anti-replay window',
        );
      }

      const rawBodyBuffer = this.extractRawBody(request);
      const expectedHex = createHmac('sha256', this.webhookSecret)
        .update(`${timestampHeader}.`)
        .update(rawBodyBuffer)
        .digest('hex');

      const providedNormalized = signatureHeader.toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(providedNormalized)) {
        throw new UnauthorizedException('Invalid webhook signature format');
      }

      const expectedBuf = Buffer.from(expectedHex, 'hex');
      const providedBuf = Buffer.from(providedNormalized, 'hex');

      if (
        expectedBuf.length !== providedBuf.length ||
        !timingSafeEqual(expectedBuf, providedBuf)
      ) {
        throw new UnauthorizedException('Invalid webhook signature');
      }

      return true;
    }

    if (this.allowLegacyUnsignedTimestamp) {
      const providedLegacy = request.header('x-webhook-secret');
      if (
        providedLegacy &&
        timingSafeEqual(this.sha256(providedLegacy), this.expectedLegacyHash)
      ) {
        return true;
      }
    }

    throw new UnauthorizedException(
      'Missing or invalid webhook authentication headers',
    );
  }

  private extractRawBody(request: RawBodyRequest<Request>): Buffer {
    if (Buffer.isBuffer(request.rawBody)) {
      return request.rawBody;
    }
    if (typeof request.rawBody === 'string') {
      return Buffer.from(request.rawBody, 'utf8');
    }
    return Buffer.from(JSON.stringify(request.body ?? {}), 'utf8');
  }

  private sha256(value: string): Buffer {
    return createHash('sha256').update(value).digest();
  }
}
