import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, WebhookDeliveryStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  decryptWebhookSecret,
  parseEncryptionKey,
  signWebhookPayload,
} from './secret-crypto.js';
import { assertSafeWebhookUrl, type DnsLookupFn } from './ssrf-guard.js';

export interface ClaimedOutboxRow {
  id: string;
  organizationId: string;
  webhookId: string;
  meetingId: string | null;
  event: string;
  payload: Prisma.JsonValue;
  attemptCount: number;
  maxAttempts: number;
  endpointUrl: string;
  endpointSecret: string;
}

export interface WebhookOutboxWorkerOptions {
  fetchFn?: typeof fetch;
  lookupFn?: DnsLookupFn;
  timeoutMs?: number;
  pollIntervalMs?: number;
  encryptionKey?: string;
  randomFn?: () => number;
}

const DEFAULT_POLL_INTERVAL_MS = 8_000;
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const DEFAULT_BATCH_SIZE = 10;
const MAX_ERROR_LENGTH = 500;

// Backoff exponencial por tentativa falha (1ª -> 15s, 2ª -> 1m, 3ª -> 5m, 4ª+ -> 30m)
const BACKOFF_STEPS_MS = [15_000, 60_000, 300_000, 1_800_000];

export function computeBackoffDelayMs(
  failedAttemptCount: number,
  randomFn: () => number = Math.random,
): number {
  const idx = Math.min(
    BACKOFF_STEPS_MS.length - 1,
    Math.max(0, failedAttemptCount - 1),
  );
  const baseMs = BACKOFF_STEPS_MS[idx];
  // Pequeno jitter de 0% a 15% para evitar thundering herd
  const jitterMs = Math.round(baseMs * 0.15 * Math.max(0, Math.min(1, randomFn())));
  return baseMs + jitterMs;
}

function truncateError(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim();
  if (!cleaned) return null;
  if (cleaned.length <= MAX_ERROR_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_ERROR_LENGTH - 3)}...`;
}

@Injectable()
export class WebhookOutboxWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookOutboxWorker.name);
  private readonly fetchFn: typeof fetch;
  private readonly lookupFn?: DnsLookupFn;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly encryptionKey: Buffer;
  private readonly randomFn: () => number;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private soonTimer: ReturnType<typeof setTimeout> | null = null;
  private isProcessing = false;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() config?: ConfigService,
    @Optional() options?: WebhookOutboxWorkerOptions,
  ) {
    this.fetchFn = options?.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.lookupFn = options?.lookupFn;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.randomFn = options?.randomFn ?? Math.random;
    const rawKey =
      options?.encryptionKey ??
      config?.get<string>('WEBHOOK_ENCRYPTION_KEY') ??
      process.env.WEBHOOK_ENCRYPTION_KEY;
    this.encryptionKey = parseEncryptionKey(rawKey);
  }

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
      return;
    }
    this.pollTimer = setInterval(() => {
      void this.processBatch().catch((err) => {
        this.logger.warn(
          `Falha no ciclo periódico do WebhookOutboxWorker: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }, this.pollIntervalMs);
    this.pollTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.soonTimer) {
      clearTimeout(this.soonTimer);
      this.soonTimer = null;
    }
  }

  /**
   * Sinal leve em memória para processar entregas recém-enfileiradas sem aguardar
   * o próximo intervalo de polling.
   */
  triggerSoon(): void {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
      return;
    }
    if (this.soonTimer) return;
    this.soonTimer = setTimeout(() => {
      this.soonTimer = null;
      void this.processBatch().catch((err) => {
        this.logger.warn(
          `Falha no disparo imediato do WebhookOutboxWorker: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }, 100);
    this.soonTimer.unref();
  }

  async processBatch(limit = DEFAULT_BATCH_SIZE): Promise<number> {
    if (this.isProcessing) return 0;
    this.isProcessing = true;

    try {
      const claimed = await this.claimBatch(limit);
      if (claimed.length === 0) return 0;

      for (const row of claimed) {
        await this.deliverClaimedRow(row);
      }

      return claimed.length;
    } finally {
      this.isProcessing = false;
    }
  }

  private async claimBatch(limit: number): Promise<ClaimedOutboxRow[]> {
    return this.prisma.$queryRaw<ClaimedOutboxRow[]>`
      WITH claimed AS (
        SELECT wd."id"
        FROM "webhook_deliveries" wd
        WHERE (
          wd."status" IN ('PENDING'::"WebhookDeliveryStatus", 'RETRYING'::"WebhookDeliveryStatus")
          AND wd."nextAttemptAt" <= NOW()
        ) OR (
          wd."status" = 'PROCESSING'::"WebhookDeliveryStatus"
          AND wd."lockedAt" < NOW() - INTERVAL '2 minutes'
        )
        ORDER BY wd."nextAttemptAt" ASC, wd."createdAt" ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "webhook_deliveries" wd
      SET
        "status" = 'PROCESSING'::"WebhookDeliveryStatus",
        "lockedAt" = NOW(),
        "updatedAt" = NOW()
      FROM claimed, "webhook_endpoints" we
      WHERE wd."id" = claimed."id"
        AND we."id" = wd."webhookId"
      RETURNING
        wd."id",
        wd."organizationId",
        wd."webhookId",
        wd."meetingId",
        wd."event",
        wd."payload",
        wd."attemptCount",
        wd."maxAttempts",
        we."url" AS "endpointUrl",
        we."secret" AS "endpointSecret"
    `;
  }

  private async deliverClaimedRow(row: ClaimedOutboxRow): Promise<void> {
    const startedAt = Date.now();
    const nextAttempt = row.attemptCount + 1;

    // 1. Revalidação Anti-SSRF no momento exato do disparo (proteção contra DNS rebinding)
    try {
      await assertSafeWebhookUrl(row.endpointUrl, this.lookupFn);
    } catch (ssrfError) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const errMsg = truncateError(
        ssrfError instanceof Error ? ssrfError.message : String(ssrfError),
      );
      await this.prisma.webhookDelivery.update({
        where: { id: row.id },
        data: {
          status: WebhookDeliveryStatus.DEAD_LETTER,
          attemptCount: nextAttempt,
          statusCode: null,
          success: false,
          errorMessage: errMsg,
          durationMs,
          lockedAt: null,
        },
      });
      this.logger.warn(
        `[Outbox DEAD_LETTER Anti-SSRF] deliveryId=${row.id} webhookId=${row.webhookId}`,
      );
      return;
    }

    // 2. Descriptografia do secret (nunca logar nem salvar em lastError)
    let plainSecret: string;
    try {
      plainSecret = decryptWebhookSecret(
        row.endpointSecret,
        this.encryptionKey,
      );
    } catch {
      const durationMs = Math.max(0, Date.now() - startedAt);
      await this.prisma.webhookDelivery.update({
        where: { id: row.id },
        data: {
          status: WebhookDeliveryStatus.DEAD_LETTER,
          attemptCount: nextAttempt,
          statusCode: null,
          success: false,
          errorMessage: 'Falha interna ao descriptografar credencial do endpoint.',
          durationMs,
          lockedAt: null,
        },
      });
      return;
    }

    const rawBody = JSON.stringify(row.payload ?? {});
    const unixTimestamp = Math.floor(Date.now() / 1000);
    const signature = signWebhookPayload(plainSecret, unixTimestamp, rawBody);

    let statusCode: number | null = null;
    let delivered = false;
    let errorMessage: string | null = null;

    try {
      const response = await this.fetchFn(row.endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-SalesIntel-Event': row.event,
          'X-SalesIntel-Timestamp': String(unixTimestamp),
          'X-SalesIntel-Signature': signature,
          'X-Webhook-Delivery-Id': row.id,
        },
        body: rawBody,
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });

      statusCode = response.status;
      if (response.ok) {
        delivered = true;
      } else {
        errorMessage = truncateError(
          `HTTP ${response.status} ${response.statusText}`.trim(),
        );
      }
    } catch (fetchError) {
      statusCode = null;
      errorMessage = truncateError(
        fetchError instanceof Error ? fetchError.message : String(fetchError),
      );
    }

    const durationMs = Math.max(0, Date.now() - startedAt);

    if (delivered) {
      await this.prisma.webhookDelivery.update({
        where: { id: row.id },
        data: {
          status: WebhookDeliveryStatus.DELIVERED,
          attemptCount: nextAttempt,
          statusCode,
          success: true,
          errorMessage: null,
          durationMs,
          deliveredAt: new Date(),
          lockedAt: null,
        },
      });
      return;
    }

    const reachedMaxAttempts = nextAttempt >= row.maxAttempts;
    if (reachedMaxAttempts) {
      await this.prisma.webhookDelivery.update({
        where: { id: row.id },
        data: {
          status: WebhookDeliveryStatus.DEAD_LETTER,
          attemptCount: nextAttempt,
          statusCode,
          success: false,
          errorMessage,
          durationMs,
          lockedAt: null,
        },
      });
      this.logger.warn(
        `[Outbox DEAD_LETTER] deliveryId=${row.id} attempts=${nextAttempt}/${row.maxAttempts} status=${statusCode ?? 'network_error'}`,
      );
      return;
    }

    const delayMs = computeBackoffDelayMs(nextAttempt, this.randomFn);
    const nextAttemptAt = new Date(Date.now() + delayMs);
    await this.prisma.webhookDelivery.update({
      where: { id: row.id },
      data: {
        status: WebhookDeliveryStatus.RETRYING,
        attemptCount: nextAttempt,
        statusCode,
        success: false,
        errorMessage,
        durationMs,
        nextAttemptAt,
        lockedAt: null,
      },
    });
    this.logger.warn(
      `[Outbox RETRYING] deliveryId=${row.id} attempt=${nextAttempt}/${row.maxAttempts} nextAttemptInMs=${delayMs}`,
    );
  }
}
