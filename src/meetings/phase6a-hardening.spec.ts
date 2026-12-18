import { createHmac } from 'node:crypto';
import type { ExecutionContext } from '@nestjs/common';
import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MeetingStatus } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { AppModule } from '../app.module.js';
import { ActionsModule } from '../actions/actions.module.js';
import { BriefingsModule } from '../briefings/briefings.module.js';
import { CaptureModule } from '../capture/capture.module.js';
import { CoachingModule } from '../coaching/coaching.module.js';
import { CrmModule } from '../crm/crm.module.js';
import { IntegrationsModule } from '../integrations/integrations.module.js';
import { PlaybooksModule } from '../playbooks/playbooks.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RoleplayModule } from '../roleplay/roleplay.module.js';
import { SemanticMemoryModule } from '../semantic-memory/semantic-memory.module.js';
import { MeetingsGateway } from './meetings.gateway.js';
import { MeetingsService } from './meetings.service.js';
import { WebhookSecretGuard } from './webhook-secret.guard.js';

function makeContext(
  headers: Record<string, string | undefined>,
  rawBody: Buffer,
): ExecutionContext {
  const normalized: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(headers)) {
    normalized[k.toLowerCase()] = v;
  }
  const req = {
    rawBody,
    body: JSON.parse(rawBody.toString('utf8')),
    header: (name: string) => normalized[name.toLowerCase()],
  };
  return {
    switchToHttp: () => ({
      getRequest: () => req,
    }),
  } as unknown as ExecutionContext;
}

function sign(secret: string, timestamp: string, rawBody: Buffer): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest('hex');
}

describe('Fase 6A — Hardening AppSec, HMAC Anti-Replay, Superfície Limpa e OITIVA_LEGAL_V3', () => {
  const SECRET = 'oitiva-webhook-secret-test-2026';

  function createGuard(allowLegacy = false) {
    const config = {
      getOrThrow: vi.fn((key: string) => {
        if (key === 'AWS_WEBHOOK_SECRET') return SECRET;
        throw new Error(`Missing ${key}`);
      }),
      get: vi.fn((key: string) => {
        if (key === 'ALLOW_LEGACY_UNSIGNED_TIMESTAMP_WEBHOOK') {
          return allowLegacy ? 'true' : 'false';
        }
        return undefined;
      }),
    } as unknown as ConfigService;
    return new WebhookSecretGuard(config);
  }

  it('WebhookSecretGuard aceita assinatura HMAC-SHA256 válida com timestamp atual', () => {
    const guard = createGuard(false);
    const rawBody = Buffer.from(
      JSON.stringify({ meetingId: '11111111-1111-4111-8111-111111111111' }),
      'utf8',
    );
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = sign(SECRET, ts, rawBody);

    const ctx = makeContext(
      { 'x-webhook-timestamp': ts, 'x-webhook-signature': sig },
      rawBody,
    );
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('WebhookSecretGuard rejeita replay (> 5 min passado), futuro (> 5 min), header ausente, assinatura inválida e legado quando desativado', () => {
    const guard = createGuard(false);
    const rawBody = Buffer.from(
      JSON.stringify({ meetingId: '11111111-1111-4111-8111-111111111111' }),
      'utf8',
    );
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Replay (> 5 min no passado)
    const oldTs = String(nowSec - 305);
    expect(() =>
      guard.canActivate(
        makeContext(
          {
            'x-webhook-timestamp': oldTs,
            'x-webhook-signature': sign(SECRET, oldTs, rawBody),
          },
          rawBody,
        ),
      ),
    ).toThrow(UnauthorizedException);

    // 2. Futuro (> 5 min à frente)
    const futureTs = String(nowSec + 305);
    expect(() =>
      guard.canActivate(
        makeContext(
          {
            'x-webhook-timestamp': futureTs,
            'x-webhook-signature': sign(SECRET, futureTs, rawBody),
          },
          rawBody,
        ),
      ),
    ).toThrow(UnauthorizedException);

    // 3. Falta header
    expect(() =>
      guard.canActivate(
        makeContext({ 'x-webhook-timestamp': String(nowSec) }, rawBody),
      ),
    ).toThrow(UnauthorizedException);

    // 4. Assinatura inválida
    expect(() =>
      guard.canActivate(
        makeContext(
          {
            'x-webhook-timestamp': String(nowSec),
            'x-webhook-signature': '0'.repeat(64),
          },
          rawBody,
        ),
      ),
    ).toThrow(UnauthorizedException);

    // 5. Header legado rejeitado quando ALLOW_LEGACY_UNSIGNED_TIMESTAMP_WEBHOOK=false
    expect(() =>
      guard.canActivate(
        makeContext({ 'x-webhook-secret': SECRET }, rawBody),
      ),
    ).toThrow(UnauthorizedException);
  });

  it('AppModule desregistrou os 8 módulos legados de vendas e preservou SemanticMemoryModule', () => {
    const imports =
      (Reflect.getMetadata('imports', AppModule) as unknown[]) ?? [];

    expect(imports).toContain(SemanticMemoryModule);
    for (const deadModule of [
      CrmModule,
      RoleplayModule,
      CoachingModule,
      PlaybooksModule,
      ActionsModule,
      CaptureModule,
      BriefingsModule,
      IntegrationsModule,
    ]) {
      expect(imports).not.toContain(deadModule);
    }
  });

  it('MeetingsService.processAwsWebhook processa payload OITIVA_LEGAL_V3 sem campos comerciais', async () => {
    const meetingUpdate = vi.fn().mockResolvedValue({});
    const scoreUpsert = vi.fn().mockResolvedValue({});
    const actionDeleteMany = vi.fn().mockResolvedValue({});
    const emitAnalyzed = vi.fn();

    const txMock = {
      meeting: {
        findUnique: vi.fn().mockResolvedValue({
          id: '22222222-2222-4222-8222-222222222222',
          organizationId: 'org-oitiva-1',
          title: 'Audiência de Instrução TRT-15',
          userId: 'user-adv-1',
          status: MeetingStatus.PENDING,
          audioUrl: null,
          scorecardResults: null,
          transcriptSegments: null,
          objections: null,
          talkMetrics: null,
          dealHealth: null,
          coachingRewrites: null,
          handoffAudit: null,
          whatsappKit: null,
          billedMinutes: null,
          complianceScore: null,
          actionItems: [],
        }),
        update: meetingUpdate,
      },
      complianceScore: { upsert: scoreUpsert },
      actionItem: { deleteMany: actionDeleteMany, createMany: vi.fn() },
    };

    const prisma = {
      $transaction: vi.fn((fn: (tx: typeof txMock) => Promise<unknown>) =>
        fn(txMock),
      ),
    } as unknown as PrismaService;

    const gateway = {
      emitMeetingAnalyzed: emitAnalyzed,
    } as unknown as MeetingsGateway;

    const config = {
      get: vi.fn(() => undefined),
      getOrThrow: vi.fn((key: string) =>
        key === 'S3_BUCKET_NAME' ? 'test-bucket' : 'us-east-2',
      ),
    } as unknown as ConfigService;

    const service = new MeetingsService(prisma, gateway, config);

    const res = await service.processAwsWebhook({
      meetingId: '22222222-2222-4222-8222-222222222222',
      status: MeetingStatus.COMPLETED,
      audioUrl: 's3://test-bucket/meetings/user-adv-1/22222222-2222-4222-8222-222222222222/audio.mp3',
      promptVersion: 'OITIVA_LEGAL_V3',
      hearingSummary:
        'Audiência trabalhista sobre horas extras e intervalo intrajornada.',
      legalTopics: ['horas extras', 'intervalo intrajornada'],
      keyFacts: [
        {
          fact: 'Preposto admitiu fechamento do caixa após 18h.',
          speaker: 'Speaker 1',
          segmentIds: ['S002'],
          verbatimQuote: 'fechando o caixa apos 18h',
          timestampSeconds: 15,
          verified: true,
        },
      ],
      proceduralIncidents: [
        {
          type: 'CONTRADITA',
          label: 'Contradita de Testemunha',
          segmentId: 'S003',
          timestampSeconds: 34,
        },
      ],
      transcriptSegments: [
        {
          segmentId: 'S001',
          startSeconds: 0,
          endSeconds: 120,
          speaker: 'Speaker 0',
          text: 'Aberta a audiência.',
        },
      ],
      durationSeconds: 185,
      usageMetrics: {
        sttProvider: 'deepgram_nova2',
        modelId: 'amazon.nova-lite-v1:0',
        inputTokens: 400,
        outputTokens: 150,
      },
    });

    expect(res.meetingId).toBe('22222222-2222-4222-8222-222222222222');
    expect(meetingUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: MeetingStatus.COMPLETED,
          billedMinutes: 4, // ceil(185 / 60)
          aiTelemetry: expect.objectContaining({
            promptVersion: 'OITIVA_LEGAL_V3',
            legalTopics: ['horas extras', 'intervalo intrajornada'],
          }),
        }),
      }),
    );
    expect(scoreUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          notes: expect.stringContaining('Resumo: Audiência trabalhista'),
        }),
      }),
    );
    expect(emitAnalyzed).toHaveBeenCalledTimes(1);
  });
});
