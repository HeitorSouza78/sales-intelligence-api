import { WebhookDeliveryStatus } from '@prisma/client';
import { vi } from 'vitest';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  encryptWebhookSecret,
  parseEncryptionKey,
} from './secret-crypto.js';
import type { DnsLookupFn } from './ssrf-guard.js';
import {
  type ClaimedOutboxRow,
  computeBackoffDelayMs,
  WebhookOutboxWorker,
} from './webhook-outbox.worker.js';

const TEST_KEY_HEX =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ORG_A = '00000000-0000-4000-8000-000000000001';
const WEBHOOK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DELIVERY_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const MEETING_ID = '22222222-2222-4222-8222-222222222222';

const PUBLIC_LOOKUP: DnsLookupFn = vi
  .fn()
  .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);

function buildClaimedRow(
  overrides?: Partial<ClaimedOutboxRow>,
): ClaimedOutboxRow {
  const key = parseEncryptionKey(TEST_KEY_HEX);
  return {
    id: DELIVERY_ID,
    organizationId: ORG_A,
    webhookId: WEBHOOK_ID,
    meetingId: MEETING_ID,
    event: 'MEETING_COMPLETED',
    payload: {
      event: 'MEETING_COMPLETED',
      meeting: { id: MEETING_ID, title: 'Demo Acme', complianceScore: 91 },
    },
    attemptCount: 0,
    maxAttempts: 5,
    endpointUrl: 'https://crm.example.com/webhooks',
    endpointSecret: encryptWebhookSecret('super-secret-key-1234', key),
    ...overrides,
  };
}

describe('WebhookOutboxWorker (SKIP LOCKED, Backoff Exponencial, Anti-SSRF & Dead-Letter)', () => {
  const makeWorker = (options: {
    claimedRows: ClaimedOutboxRow[];
    fetchFn?: typeof fetch;
    lookupFn?: DnsLookupFn;
  }) => {
    const queryRawMock = vi.fn().mockResolvedValue(options.claimedRows);
    const updateMock = vi.fn().mockResolvedValue({});
    const prisma = {
      $queryRaw: queryRawMock,
      webhookDelivery: {
        update: updateMock,
      },
    } as unknown as PrismaService;

    const fetchMock =
      options.fetchFn ??
      (vi.fn().mockResolvedValue(new Response('ok', { status: 200 })) as unknown as typeof fetch);

    const worker = new WebhookOutboxWorker(prisma, undefined, {
      fetchFn: fetchMock,
      lookupFn: options.lookupFn ?? PUBLIC_LOOKUP,
      encryptionKey: TEST_KEY_HEX,
      randomFn: () => 0,
    });

    return { worker, queryRawMock, updateMock, fetchMock };
  };

  it('entrega com sucesso (200) enviando HMAC-SHA256 + X-Webhook-Delivery-Id e marca DELIVERED', async () => {
    const row = buildClaimedRow();
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('ok', { status: 200 }));
    const { worker, updateMock } = makeWorker({
      claimedRows: [row],
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const processed = await worker.processBatch();

    expect(processed).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers['X-SalesIntel-Event']).toBe('MEETING_COMPLETED');
    expect(headers['X-SalesIntel-Signature']).toMatch(/^sha256=[a-f0-9]{64}$/);
    expect(headers['X-Webhook-Delivery-Id']).toBe(DELIVERY_ID);

    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: DELIVERY_ID },
        data: expect.objectContaining({
          status: WebhookDeliveryStatus.DELIVERED,
          attemptCount: 1,
          statusCode: 200,
          success: true,
          lockedAt: null,
          errorMessage: null,
        }),
      }),
    );
  });

  it('HTTP 500 agenda RETRYING com backoff exponencial no futuro e promove para DEAD_LETTER ao atingir maxAttempts', async () => {
    // 1ª falha (attemptCount 0 -> 1 < 5) => RETRYING
    const before = Date.now();
    const { worker: workerRetry, updateMock: updateRetry } = makeWorker({
      claimedRows: [buildClaimedRow({ attemptCount: 0, maxAttempts: 5 })],
      fetchFn: vi
        .fn()
        .mockResolvedValue(
          new Response('Internal Error', { status: 500 }),
        ) as unknown as typeof fetch,
    });

    await workerRetry.processBatch();
    const retryUpdateData = updateRetry.mock.calls[0][0].data as {
      status: WebhookDeliveryStatus;
      attemptCount: number;
      nextAttemptAt: Date;
      lockedAt: null;
    };
    expect(retryUpdateData.status).toBe(WebhookDeliveryStatus.RETRYING);
    expect(retryUpdateData.attemptCount).toBe(1);
    expect(retryUpdateData.lockedAt).toBeNull();
    expect(retryUpdateData.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(
      before + computeBackoffDelayMs(1, () => 0) - 50,
    );

    // Última tentativa (attemptCount 4 -> 5 >= 5) => DEAD_LETTER
    const { worker: workerDlq, updateMock: updateDlq } = makeWorker({
      claimedRows: [buildClaimedRow({ attemptCount: 4, maxAttempts: 5 })],
      fetchFn: vi
        .fn()
        .mockRejectedValue(new Error('ETIMEDOUT')) as unknown as typeof fetch,
    });

    await workerDlq.processBatch();
    expect(updateDlq).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: DELIVERY_ID },
        data: expect.objectContaining({
          status: WebhookDeliveryStatus.DEAD_LETTER,
          attemptCount: 5,
          success: false,
          lockedAt: null,
        }),
      }),
    );
  });

  it('bloqueio anti-SSRF no momento do disparo move diretamente para DEAD_LETTER sem chamar fetch', async () => {
    const fetchMock = vi.fn();
    const privateLookup: DnsLookupFn = vi
      .fn()
      .mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);

    const { worker, updateMock } = makeWorker({
      claimedRows: [buildClaimedRow()],
      fetchFn: fetchMock as unknown as typeof fetch,
      lookupFn: privateLookup,
    });

    await worker.processBatch();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: DELIVERY_ID },
        data: expect.objectContaining({
          status: WebhookDeliveryStatus.DEAD_LETTER,
          success: false,
          lockedAt: null,
        }),
      }),
    );
  });

  it('claimBatch usa FOR UPDATE SKIP LOCKED e recupera entregas travadas em PROCESSING (lockedAt antigo)', async () => {
    const stuckRow = buildClaimedRow({ attemptCount: 1 });
    const { worker, queryRawMock, updateMock } = makeWorker({
      claimedRows: [stuckRow],
    });

    const processed = await worker.processBatch(10);

    expect(processed).toBe(1);
    const sqlFragments = (queryRawMock.mock.calls[0][0] as TemplateStringsArray).join(
      ' ',
    );
    expect(sqlFragments).toContain('FOR UPDATE SKIP LOCKED');
    expect(sqlFragments).toContain("INTERVAL '2 minutes'");
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: WebhookDeliveryStatus.DELIVERED,
          attemptCount: 2,
        }),
      }),
    );
  });
});
