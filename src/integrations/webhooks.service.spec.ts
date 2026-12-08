import {
  BadRequestException,
  type ExecutionContext,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole, WebhookDeliveryStatus } from '@prisma/client';
import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { RolesGuard } from '../auth/roles.guard.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  ENCRYPTED_SECRET_PREFIX,
  encryptWebhookSecret,
  parseEncryptionKey,
} from './secret-crypto.js';
import { WebhookOutboxWorker } from './webhook-outbox.worker.js';
import { WebhooksController } from './webhooks.controller.js';
import {
  maskWebhookSecret,
  signWebhookPayload,
  WebhooksService,
} from './webhooks.service.js';

const ORG_A = '00000000-0000-4000-8000-000000000001';
const ORG_B = '00000000-0000-4000-8000-000000000002';
const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const WEBHOOK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEETING_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TEST_ENCRYPTION_KEY_HEX = '0123456789abcdef'.repeat(4);
const TEST_ENCRYPTION_KEY = parseEncryptionKey(TEST_ENCRYPTION_KEY_HEX);

const PUBLIC_LOOKUP = vi.fn().mockResolvedValue([
  { address: '54.86.9.50', family: 4 },
]);

function makePrismaMock() {
  const endpointCreate = vi.fn();
  const endpointFindMany = vi.fn();
  const endpointFindFirst = vi.fn();
  const endpointUpdate = vi.fn();
  const endpointDeleteMany = vi.fn();
  const deliveryCreate = vi.fn().mockResolvedValue({ id: 'del-1' });

  const prisma = {
    webhookEndpoint: {
      create: endpointCreate,
      findMany: endpointFindMany,
      findFirst: endpointFindFirst,
      update: endpointUpdate,
      deleteMany: endpointDeleteMany,
    },
    webhookDelivery: {
      create: deliveryCreate,
    },
  } as unknown as PrismaService;

  return {
    prisma,
    endpointCreate,
    endpointFindMany,
    endpointFindFirst,
    endpointUpdate,
    endpointDeleteMany,
    deliveryCreate,
  };
}

describe('WebhooksService', () => {
  it('gera assinatura HMAC-SHA256 determinística sobre ${timestamp}.${rawBody}', () => {
    const secret = '0123456789abcdef0123456789abcdef';
    const timestamp = 1733060000;
    const rawBody = JSON.stringify({ event: 'MEETING_COMPLETED', ok: true });

    const expected = `sha256=${createHmac('sha256', secret)
      .update(`${timestamp}.${rawBody}`)
      .digest('hex')}`;

    expect(signWebhookPayload(secret, timestamp, rawBody)).toBe(expected);
    expect(maskWebhookSecret(secret)).toBe('whsec_...cdef');
  });

  it('retorna secret em texto puro apenas na criação e mascara na listagem GET', async () => {
    const { prisma, endpointCreate, endpointFindMany } = makePrismaMock();
    const now = new Date();

    endpointCreate.mockImplementation(
      async (args: {
        data: {
          userId: string;
          name: string;
          url: string;
          secret: string;
          events: string[];
          complianceThreshold: number;
          isActive: boolean;
        };
      }) => ({
        id: WEBHOOK_ID,
        ...args.data,
        createdAt: now,
        updatedAt: now,
      }),
    );

    const service = new WebhooksService(prisma, undefined, {
      lookupFn: PUBLIC_LOOKUP,
      retryDelaysMs: [0, 0],
      encryptionKey: TEST_ENCRYPTION_KEY_HEX,
    });

    const created = await service.create(ORG_A, USER_A, {
      name: 'Zapier CRM',
      url: 'https://hooks.zapier.com/hooks/catch/1/2/',
      events: ['MEETING_COMPLETED', 'MEETING_COMPLETED'],
    });

    expect(created.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(created.secretPreview).toBe(`whsec_...${created.secret.slice(-4)}`);
    expect(created.events).toEqual(['MEETING_COMPLETED']);

    // Verifica que o valor salvo no banco foi criptografado com AES-256-GCM (enc:v1:)
    const createCall = endpointCreate.mock.calls[0] as
      | [{ data: { secret: string } }]
      | undefined;
    const persistedSecret = createCall?.[0].data.secret ?? '';
    expect(persistedSecret.startsWith(ENCRYPTED_SECRET_PREFIX)).toBe(true);
    expect(persistedSecret).not.toContain(created.secret);

    endpointFindMany.mockResolvedValue([
      {
        id: WEBHOOK_ID,
        organizationId: ORG_A,
        userId: USER_A,
        name: 'Zapier CRM',
        url: 'https://hooks.zapier.com/hooks/catch/1/2/',
        secret: persistedSecret,
        events: ['MEETING_COMPLETED'],
        complianceThreshold: 70,
        isActive: true,
        createdAt: now,
        updatedAt: now,
        deliveries: [],
      },
    ]);

    const listed = await service.findAllByOrganization(ORG_A);
    expect(listed).toHaveLength(1);
    expect(listed[0].secretPreview).toBe(`whsec_...${created.secret.slice(-4)}`);
    expect('secret' in listed[0]).toBe(false);
  });

  it('garante isolamento multi-tenant entre organizações (anti-IDOR) em update, remove e sendTestWebhook', async () => {
    const { prisma, endpointFindFirst, endpointDeleteMany } = makePrismaMock();
    endpointFindFirst.mockResolvedValue(null);
    endpointDeleteMany.mockResolvedValue({ count: 0 });

    const service = new WebhooksService(prisma, undefined, {
      lookupFn: PUBLIC_LOOKUP,
      retryDelaysMs: [0, 0],
      encryptionKey: TEST_ENCRYPTION_KEY_HEX,
    });

    await expect(
      service.update(ORG_A, WEBHOOK_ID, { name: 'Alterado por outra org' }),
    ).rejects.toThrow(NotFoundException);

    await expect(service.remove(ORG_A, WEBHOOK_ID)).rejects.toThrow(
      NotFoundException,
    );

    await expect(service.sendTestWebhook(ORG_A, WEBHOOK_ID)).rejects.toThrow(
      NotFoundException,
    );

    expect(endpointFindFirst).toHaveBeenCalledWith({
      where: { id: WEBHOOK_ID, organizationId: ORG_A },
    });
    expect(endpointDeleteMany).toHaveBeenCalledWith({
      where: { id: WEBHOOK_ID, organizationId: ORG_A },
    });
  });

  it('envia headers HMAC corretos e dispara LOW_COMPLIANCE_ALERT apenas quando score < threshold', async () => {
    const { prisma, endpointFindMany, deliveryCreate } = makePrismaMock();
    const secret = 'a'.repeat(64);

    endpointFindMany.mockResolvedValue([
      {
        id: WEBHOOK_ID,
        userId: USER_B,
        name: 'CRM + Alerta Slack',
        url: 'https://hooks.slack.com/services/T00/B00/XXX',
        secret: encryptWebhookSecret(secret, TEST_ENCRYPTION_KEY),
        events: ['MEETING_COMPLETED', 'LOW_COMPLIANCE_ALERT'],
        complianceThreshold: 70,
        isActive: true,
      },
    ]);

    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );

    const service = new WebhooksService(prisma, undefined, {
      fetchFn: fetchFn as unknown as typeof fetch,
      lookupFn: PUBLIC_LOOKUP,
      retryDelaysMs: [0, 0],
      encryptionKey: TEST_ENCRYPTION_KEY_HEX,
    });

    // Score 55 < 70 -> deve disparar MEETING_COMPLETED e LOW_COMPLIANCE_ALERT
    await service.dispatchForMeeting(ORG_B, {
      id: MEETING_ID,
      title: 'Discovery Enterprise',
      status: 'COMPLETED',
      meetingType: 'SALES_DISCOVERY',
      complianceScore: 55,
      summary: 'Faltou próximo passo claro.',
      actionItems: [{ type: 'ACTION_ITEM', description: 'Enviar proposta' }],
    });

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(deliveryCreate).toHaveBeenCalledTimes(2);

    const [firstUrl, firstInit] = fetchFn.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(firstUrl).toBe('https://hooks.slack.com/services/T00/B00/XXX');
    const headers = firstInit.headers as Record<string, string>;
    const body = firstInit.body as string;
    expect(headers['X-SalesIntel-Event']).toBe('MEETING_COMPLETED');
    expect(headers['X-SalesIntel-Signature']).toBe(
      signWebhookPayload(secret, Number(headers['X-SalesIntel-Timestamp']), body),
    );

    const [, secondInit] = fetchFn.mock.calls[1] as [string, RequestInit];
    const secondHeaders = secondInit.headers as Record<string, string>;
    expect(secondHeaders['X-SalesIntel-Event']).toBe('LOW_COMPLIANCE_ALERT');

    // Score 85 >= 70 -> dispara APENAS MEETING_COMPLETED
    fetchFn.mockClear();
    await service.dispatchForMeeting(ORG_B, {
      id: MEETING_ID,
      title: 'Fechamento',
      status: 'COMPLETED',
      meetingType: 'SALES_DEMO',
      complianceScore: 85,
      summary: 'Excelente aderência.',
      actionItems: [],
    });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [, onlyInit] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect((onlyInit.headers as Record<string, string>)['X-SalesIntel-Event']).toBe(
      'MEETING_COMPLETED',
    );
  });

  it('faz retry em HTTP 5xx / erro de rede, mas NÃO faz retry em HTTP 4xx', async () => {
    const { prisma, endpointFindFirst, deliveryCreate } = makePrismaMock();
    endpointFindFirst.mockResolvedValue({
      id: WEBHOOK_ID,
      userId: USER_A,
      name: 'CRM',
      url: 'https://crm.example.com/webhook',
      secret: 'b'.repeat(64),
      events: ['MEETING_COMPLETED'],
      complianceThreshold: 70,
      isActive: true,
    });

    // Cenário 1: 500 -> 502 -> 200 (2 retries com sucesso na 3a tentativa)
    const fetch5xxThenOk = vi
      .fn()
      .mockResolvedValueOnce(new Response('err', { status: 500 }))
      .mockResolvedValueOnce(new Response('bad gw', { status: 502 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));

    const serviceRetry = new WebhooksService(prisma, undefined, {
      fetchFn: fetch5xxThenOk as unknown as typeof fetch,
      lookupFn: PUBLIC_LOOKUP,
      retryDelaysMs: [0, 0],
      encryptionKey: TEST_ENCRYPTION_KEY_HEX,
    });

    const resultOk = await serviceRetry.sendTestWebhook(ORG_A, WEBHOOK_ID);
    expect(resultOk.success).toBe(true);
    expect(resultOk.statusCode).toBe(200);
    expect(fetch5xxThenOk).toHaveBeenCalledTimes(3);

    // Cenário 2: 400 Bad Request -> não deve refazer tentativas
    const fetch4xx = vi
      .fn()
      .mockResolvedValue(new Response('bad request', { status: 400 }));

    const serviceNoRetry = new WebhooksService(prisma, undefined, {
      fetchFn: fetch4xx as unknown as typeof fetch,
      lookupFn: PUBLIC_LOOKUP,
      retryDelaysMs: [0, 0],
      encryptionKey: TEST_ENCRYPTION_KEY_HEX,
    });

    const result400 = await serviceNoRetry.sendTestWebhook(ORG_A, WEBHOOK_ID);
    expect(result400.success).toBe(false);
    expect(result400.statusCode).toBe(400);
    expect(fetch4xx).toHaveBeenCalledTimes(1);
    expect(deliveryCreate).toHaveBeenCalledTimes(2);
  });

  it('observabilidade & retry manual: filtra entregas por organizationId, reseta DEAD_LETTER para PENDING e bloqueia DELIVERED / cross-org / SELLER (403)', async () => {
    const DELIVERY_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const deliveryFindMany = vi.fn().mockResolvedValue([
      {
        id: DELIVERY_ID,
        event: 'MEETING_COMPLETED',
        status: WebhookDeliveryStatus.DEAD_LETTER,
        attemptCount: 5,
        maxAttempts: 5,
        statusCode: 502,
        errorMessage: 'HTTP 502 Bad Gateway',
        nextAttemptAt: new Date('2026-12-07T10:00:00Z'),
        deliveredAt: null,
        createdAt: new Date('2026-12-07T09:00:00Z'),
        webhook: {
          id: WEBHOOK_ID,
          name: 'CRM',
          url: 'https://crm.example.com/hook',
        },
        meeting: { id: MEETING_ID, title: 'Demo Acme' },
      },
    ]);
    const deliveryCount = vi
      .fn()
      .mockResolvedValueOnce(12)
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(1);
    const deliveryFindFirst = vi.fn();
    const deliveryUpdate = vi.fn().mockResolvedValue({
      id: DELIVERY_ID,
      event: 'MEETING_COMPLETED',
      status: WebhookDeliveryStatus.PENDING,
      attemptCount: 0,
      maxAttempts: 5,
      statusCode: 502,
      errorMessage: null,
      nextAttemptAt: new Date(),
      deliveredAt: null,
      createdAt: new Date('2026-12-07T09:00:00Z'),
      webhook: {
        id: WEBHOOK_ID,
        name: 'CRM',
        url: 'https://crm.example.com/hook',
      },
      meeting: { id: MEETING_ID, title: 'Demo Acme' },
    });

    const prisma = {
      webhookDelivery: {
        findMany: deliveryFindMany,
        count: deliveryCount,
        findFirst: deliveryFindFirst,
        update: deliveryUpdate,
      },
    } as unknown as PrismaService;

    const triggerSoonMock = vi.fn();
    const workerMock = {
      triggerSoon: triggerSoonMock,
    } as unknown as WebhookOutboxWorker;

    const service = new WebhooksService(
      prisma,
      undefined,
      { encryptionKey: TEST_ENCRYPTION_KEY_HEX },
      workerMock,
    );

    const list = await service.listDeliveries(ORG_A, { limit: 20 });
    expect(list.items).toHaveLength(1);
    expect(list.summary).toEqual({
      deliveredLast24h: 12,
      pendingOrRetrying: 2,
      deadLetter: 1,
    });
    expect(deliveryFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ organizationId: ORG_A }),
      }),
    );

    // Retry em DEAD_LETTER -> reseta para PENDING e aciona triggerSoon
    deliveryFindFirst.mockResolvedValueOnce({
      id: DELIVERY_ID,
      status: WebhookDeliveryStatus.DEAD_LETTER,
    });
    const retried = await service.retryDelivery(ORG_A, DELIVERY_ID);
    expect(retried.status).toBe(WebhookDeliveryStatus.PENDING);
    expect(retried.attemptCount).toBe(0);
    expect(triggerSoonMock).toHaveBeenCalledTimes(1);

    // Retry em DELIVERED -> 400 BadRequestException
    deliveryFindFirst.mockResolvedValueOnce({
      id: DELIVERY_ID,
      status: WebhookDeliveryStatus.DELIVERED,
    });
    await expect(service.retryDelivery(ORG_A, DELIVERY_ID)).rejects.toThrow(
      BadRequestException,
    );

    // Cross-org -> 404 NotFoundException
    deliveryFindFirst.mockResolvedValueOnce(null);
    await expect(service.retryDelivery(ORG_B, DELIVERY_ID)).rejects.toThrow(
      NotFoundException,
    );

    // RBAC: SELLER recebe 403 Forbidden no WebhooksController
    const guard = new RolesGuard(new Reflector());
    const handler = Object.getOwnPropertyDescriptor(
      WebhooksController.prototype,
      'listDeliveries',
    )?.value as object;
    const ctxSeller = {
      getHandler: () => handler,
      getClass: () => WebhooksController,
      switchToHttp: () => ({
        getRequest: () => ({
          user: { id: USER_A, organizationId: ORG_A, role: UserRole.SELLER },
        }),
      }),
    } as unknown as ExecutionContext;
    expect(() => guard.canActivate(ctxSeller)).toThrow(ForbiddenException);
  });
});
