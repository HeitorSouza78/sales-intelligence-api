import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  CreateWebhookDto,
  UpdateWebhookDto,
  type WebhookEventType,
} from './dto/webhook.dto.js';
import {
  decryptWebhookSecret,
  encryptWebhookSecret,
  isEncryptedWebhookSecret,
  parseEncryptionKey,
} from './secret-crypto.js';
import { assertSafeWebhookUrl, type DnsLookupFn } from './ssrf-guard.js';

export interface MeetingWebhookPayloadData {
  id: string;
  title: string;
  status: string;
  meetingType: string | null;
  complianceScore: number | null;
  summary: string | null;
  actionItems: Array<{
    type: string;
    description: string;
  }>;
}

export interface WebhookDeliverySummary {
  id: string;
  meetingId: string | null;
  event: string;
  statusCode: number | null;
  success: boolean;
  errorMessage: string | null;
  durationMs: number;
  createdAt: Date;
}

export interface SafeWebhookEndpointResponse {
  id: string;
  name: string;
  url: string;
  secretPreview: string;
  events: string[];
  complianceThreshold: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  deliveries?: WebhookDeliverySummary[];
}

export interface CreatedWebhookEndpointResponse extends SafeWebhookEndpointResponse {
  secret: string;
}

export interface WebhookDeliveryResult {
  deliveryId: string | null;
  event: WebhookEventType;
  success: boolean;
  statusCode: number | null;
  errorMessage: string | null;
  durationMs: number;
}

export interface WebhooksServiceOptions {
  fetchFn?: typeof fetch;
  lookupFn?: DnsLookupFn;
  retryDelaysMs?: number[];
  timeoutMs?: number;
  encryptionKey?: string;
}

const DEFAULT_RETRY_DELAYS_MS = [500, 1500];
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_ERROR_MESSAGE_LENGTH = 500;

export function generateWebhookSecret(): string {
  return randomBytes(32).toString('hex');
}

export function maskWebhookSecret(secret: string): string {
  const suffix = secret.length >= 4 ? secret.slice(-4) : '****';
  return `whsec_...${suffix}`;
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

function truncateErrorMessage(message: string | null | undefined): string | null {
  if (!message) return null;
  const cleaned = message.trim();
  if (!cleaned) return null;
  if (cleaned.length <= MAX_ERROR_MESSAGE_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3)}...`;
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);
  private readonly fetchFn: typeof fetch;
  private readonly lookupFn?: DnsLookupFn;
  private readonly retryDelaysMs: number[];
  private readonly timeoutMs: number;
  private readonly encryptionKey: Buffer;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() config?: ConfigService,
    @Optional() options?: WebhooksServiceOptions,
  ) {
    this.fetchFn = options?.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.lookupFn = options?.lookupFn;
    this.retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const rawKey =
      options?.encryptionKey ??
      config?.get<string>('WEBHOOK_ENCRYPTION_KEY') ??
      process.env.WEBHOOK_ENCRYPTION_KEY;
    this.encryptionKey = parseEncryptionKey(rawKey);
  }

  private resolvePlainSecret(storedSecret: string): string {
    return decryptWebhookSecret(storedSecret, this.encryptionKey);
  }

  private toSafeResponse(
    endpoint: {
      id: string;
      name: string;
      url: string;
      secret: string;
      events: string[];
      complianceThreshold: number;
      isActive: boolean;
      createdAt: Date;
      updatedAt: Date;
      deliveries?: WebhookDeliverySummary[];
    },
    plainSecretOverride?: string,
  ): SafeWebhookEndpointResponse {
    const plainSecret =
      plainSecretOverride ?? this.resolvePlainSecret(endpoint.secret);
    const base: SafeWebhookEndpointResponse = {
      id: endpoint.id,
      name: endpoint.name,
      url: endpoint.url,
      secretPreview: maskWebhookSecret(plainSecret),
      events: endpoint.events,
      complianceThreshold: endpoint.complianceThreshold,
      isActive: endpoint.isActive,
      createdAt: endpoint.createdAt,
      updatedAt: endpoint.updatedAt,
    };

    if (endpoint.deliveries !== undefined) {
      base.deliveries = endpoint.deliveries;
    }

    return base;
  }

  async create(
    organizationId: string,
    userId: string,
    dto: CreateWebhookDto,
  ): Promise<CreatedWebhookEndpointResponse> {
    const validatedUrl = await assertSafeWebhookUrl(dto.url, this.lookupFn);
    const uniqueEvents = Array.from(new Set(dto.events));
    const plainSecret = generateWebhookSecret();
    const encryptedSecret = encryptWebhookSecret(
      plainSecret,
      this.encryptionKey,
    );

    const created = await this.prisma.webhookEndpoint.create({
      data: {
        organizationId,
        userId,
        name: dto.name.trim(),
        url: validatedUrl.toString(),
        secret: encryptedSecret,
        events: uniqueEvents,
        complianceThreshold: dto.complianceThreshold ?? 70,
        isActive: dto.isActive ?? true,
      },
    });

    this.logger.log(
      `Webhook endpoint created: id=${created.id} orgId=${organizationId} userId=${userId} events=${uniqueEvents.join(',')}`,
    );

    return {
      ...this.toSafeResponse(created, plainSecret),
      secret: plainSecret,
    };
  }

  async findAllByOrganization(
    organizationId: string,
  ): Promise<SafeWebhookEndpointResponse[]> {
    const endpoints = await this.prisma.webhookEndpoint.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
      include: {
        deliveries: {
          orderBy: { createdAt: 'desc' },
          take: 5,
          select: {
            id: true,
            meetingId: true,
            event: true,
            statusCode: true,
            success: true,
            errorMessage: true,
            durationMs: true,
            createdAt: true,
          },
        },
      },
    });

    return endpoints.map((ep) => this.toSafeResponse(ep));
  }

  async update(
    organizationId: string,
    id: string,
    dto: UpdateWebhookDto,
  ): Promise<SafeWebhookEndpointResponse> {
    const existing = await this.prisma.webhookEndpoint.findFirst({
      where: { id, organizationId },
    });

    if (!existing) {
      throw new NotFoundException('Webhook não encontrado.');
    }

    let validatedUrlString: string | undefined;
    if (dto.url !== undefined) {
      const validatedUrl = await assertSafeWebhookUrl(dto.url, this.lookupFn);
      validatedUrlString = validatedUrl.toString();
    }

    // Migra automaticamente secrets legados em texto puro para AES-256-GCM ao atualizar
    const upgradedSecret = isEncryptedWebhookSecret(existing.secret)
      ? undefined
      : encryptWebhookSecret(existing.secret, this.encryptionKey);

    const updated = await this.prisma.webhookEndpoint.update({
      where: { id: existing.id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(validatedUrlString !== undefined ? { url: validatedUrlString } : {}),
        ...(dto.events !== undefined
          ? { events: Array.from(new Set(dto.events)) }
          : {}),
        ...(dto.complianceThreshold !== undefined
          ? { complianceThreshold: dto.complianceThreshold }
          : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        ...(upgradedSecret !== undefined ? { secret: upgradedSecret } : {}),
      },
    });

    return this.toSafeResponse(updated);
  }

  async remove(organizationId: string, id: string): Promise<void> {
    const deleted = await this.prisma.webhookEndpoint.deleteMany({
      where: { id, organizationId },
    });

    if (deleted.count === 0) {
      throw new NotFoundException('Webhook não encontrado.');
    }
  }

  async sendTestWebhook(
    organizationId: string,
    id: string,
  ): Promise<WebhookDeliveryResult> {
    const endpoint = await this.prisma.webhookEndpoint.findFirst({
      where: { id, organizationId },
    });

    if (!endpoint) {
      throw new NotFoundException('Webhook não encontrado.');
    }

    const payload = {
      event: 'WEBHOOK_TEST' as const,
      timestamp: new Date().toISOString(),
      message: 'Ping de validação enviado pelo Sales Intelligence.',
      webhook: {
        id: endpoint.id,
        name: endpoint.name,
      },
    };

    return this.deliverToEndpoint(endpoint, 'WEBHOOK_TEST', null, payload);
  }

  async dispatchForMeeting(
    organizationId: string,
    meeting: MeetingWebhookPayloadData,
  ): Promise<void> {
    try {
      const endpoints = await this.prisma.webhookEndpoint.findMany({
        where: {
          organizationId,
          isActive: true,
        },
      });

      if (endpoints.length === 0) return;

      const tasks: Array<Promise<WebhookDeliveryResult>> = [];
      const eventTimestamp = new Date().toISOString();

      for (const endpoint of endpoints) {
        if (endpoint.events.includes('MEETING_COMPLETED')) {
          const payload = {
            event: 'MEETING_COMPLETED' as const,
            timestamp: eventTimestamp,
            meeting,
          };
          tasks.push(
            this.deliverToEndpoint(
              endpoint,
              'MEETING_COMPLETED',
              meeting.id,
              payload,
            ),
          );
        }

        if (
          endpoint.events.includes('LOW_COMPLIANCE_ALERT') &&
          meeting.complianceScore !== null &&
          meeting.complianceScore < endpoint.complianceThreshold
        ) {
          const payload = {
            event: 'LOW_COMPLIANCE_ALERT' as const,
            timestamp: eventTimestamp,
            threshold: endpoint.complianceThreshold,
            meeting,
          };
          tasks.push(
            this.deliverToEndpoint(
              endpoint,
              'LOW_COMPLIANCE_ALERT',
              meeting.id,
              payload,
            ),
          );
        }
      }

      if (tasks.length === 0) return;

      await Promise.allSettled(tasks);
    } catch (error) {
      this.logger.error(
        `Falha inesperada ao orquestrar webhooks para reunião ${meeting.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async deliverToEndpoint(
    endpoint: { id: string; url: string; secret: string },
    event: WebhookEventType,
    meetingId: string | null,
    payload: Record<string, unknown>,
  ): Promise<WebhookDeliveryResult> {
    const startedAt = Date.now();
    let statusCode: number | null = null;
    let success = false;
    let errorMessage: string | null = null;

    try {
      // Revalidação Anti-SSRF imediatamente antes do disparo (proteção contra DNS rebinding)
      await assertSafeWebhookUrl(endpoint.url, this.lookupFn);

      const plainSecret = this.resolvePlainSecret(endpoint.secret);
      const rawBody = JSON.stringify(payload);
      const maxAttempts = 1 + this.retryDelaysMs.length;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (attempt > 0) {
          await delay(this.retryDelaysMs[attempt - 1]);
        }

        const unixTimestamp = Math.floor(Date.now() / 1000);
        const signature = signWebhookPayload(
          plainSecret,
          unixTimestamp,
          rawBody,
        );

        try {
          const response = await this.fetchFn(endpoint.url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-SalesIntel-Event': event,
              'X-SalesIntel-Timestamp': String(unixTimestamp),
              'X-SalesIntel-Signature': signature,
            },
            body: rawBody,
            signal: AbortSignal.timeout(this.timeoutMs),
            redirect: 'error',
          });

          statusCode = response.status;

          if (response.ok) {
            success = true;
            errorMessage = null;
            break;
          }

          errorMessage = truncateErrorMessage(
            `HTTP ${response.status} ${response.statusText}`.trim(),
          );

          // Não refaz tentativas em erros 4xx (erro do cliente/configuração)
          if (response.status >= 400 && response.status < 500) {
            break;
          }
        } catch (fetchError) {
          statusCode = null;
          errorMessage = truncateErrorMessage(
            fetchError instanceof Error ? fetchError.message : String(fetchError),
          );
          // Erro de rede ou timeout -> prossegue para retry se houver tentativas restantes
        }
      }
    } catch (validationError) {
      statusCode = null;
      success = false;
      errorMessage = truncateErrorMessage(
        validationError instanceof Error
          ? validationError.message
          : String(validationError),
      );
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    let deliveryId: string | null = null;

    try {
      const delivery = await this.prisma.webhookDelivery.create({
        data: {
          webhookId: endpoint.id,
          meetingId,
          event,
          statusCode,
          success,
          errorMessage,
          durationMs,
        },
        select: { id: true },
      });
      deliveryId = delivery.id;
    } catch (dbError) {
      this.logger.error(
        `Falha ao registrar WebhookDelivery para webhook ${endpoint.id}: ${
          dbError instanceof Error ? dbError.message : String(dbError)
        }`,
      );
    }

    if (!success) {
      this.logger.warn(
        `Falha na entrega do webhook ${endpoint.id} (event=${event}, status=${statusCode ?? 'network_error'}, durationMs=${durationMs})`,
      );
    }

    return {
      deliveryId,
      event,
      success,
      statusCode,
      errorMessage,
      durationMs,
    };
  }
}
