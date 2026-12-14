import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  MeetingSource,
  Plan,
  SubscriptionStatus,
  UsageEventType,
} from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  assertPermanentEmailDomain,
  normalizeCanonicalEmail,
} from '../auth/email-anti-abuse.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { PLAN_CATALOG, toAwsPlanMeta } from './plan-catalog.js';
import { PlanLimitException } from './plan-limit.exception.js';
import { QuotaService } from './quota.service.js';
import { UsageLedgerService } from './usage-ledger.service.js';

const ORG_ID = '00000000-0000-4000-8000-000000000001';

function createQuotaService(overrides?: {
  org?: Record<string, unknown>;
  meetings?: Array<{ source: MeetingSource; billedMinutes: number | null }>;
  roleplayCount?: number;
  usersCount?: number;
  pendingInvitesCount?: number;
}) {
  const orgFindUniqueMock = vi.fn().mockResolvedValue({
    id: ORG_ID,
    plan: Plan.TRIAL,
    subscriptionStatus: SubscriptionStatus.TRIALING,
    trialEndsAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000),
    stripeCustomerId: null,
    currentPeriodStart: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    ...overrides?.org,
  });
  const meetingFindManyMock = vi
    .fn()
    .mockResolvedValue(overrides?.meetings ?? []);
  const roleplayCountMock = vi
    .fn()
    .mockResolvedValue(overrides?.roleplayCount ?? 0);
  const userCountMock = vi.fn().mockResolvedValue(overrides?.usersCount ?? 1);
  const inviteCountMock = vi
    .fn()
    .mockResolvedValue(overrides?.pendingInvitesCount ?? 0);

  const prisma = {
    organization: { findUnique: orgFindUniqueMock },
    meeting: { findMany: meetingFindManyMock },
    roleplaySession: { count: roleplayCountMock },
    user: { count: userCountMock },
    organizationInvite: { count: inviteCountMock },
  } as unknown as PrismaService;

  return { service: new QuotaService(prisma) };
}

describe('Anti-Abuso de E-mail & Catálogo AWS', () => {
  it('bloqueia domínios descartáveis conhecidos e normaliza canonicalEmail (Gmail + aliases)', () => {
    expect(() => assertPermanentEmailDomain('teste@10minutemail.com')).toThrow(
      BadRequestException,
    );
    expect(() => assertPermanentEmailDomain('abc@yopmail.com')).toThrow(
      BadRequestException,
    );
    expect(() =>
      assertPermanentEmailDomain('joao.silva@empresa.com.br'),
    ).not.toThrow();

    const a = normalizeCanonicalEmail('joao+trial1@gmail.com');
    const b = normalizeCanonicalEmail('J.O.A.O@googlemail.com');
    expect(a).toBe('joao@gmail.com');
    expect(b).toBe('joao@gmail.com');
    expect(a).toBe(b);
  });

  it('toAwsPlanMeta mapeia apenas SCALE para ENTERPRISE preservando compatibilidade com Lambda 2', () => {
    expect(toAwsPlanMeta(Plan.TRIAL)).toBe('BASIC');
    expect(toAwsPlanMeta(Plan.SOLO)).toBe('BASIC');
    expect(toAwsPlanMeta(Plan.STARTER)).toBe('BASIC');
    expect(toAwsPlanMeta(Plan.GROWTH)).toBe('BASIC');
    expect(toAwsPlanMeta(Plan.SCALE)).toBe('ENTERPRISE');
    expect(toAwsPlanMeta(Plan.ENTERPRISE)).toBe('ENTERPRISE');
  });
});

describe('QuotaService (Motor de Quotas Duplas)', () => {
  it('TRIAL bloqueia Bot (402 FEATURE_NOT_IN_PLAN), trava na 3ª reunião e trava após 7 dias', async () => {
    // 1) Bot bloqueado no Trial
    const { service: trialBot } = createQuotaService();
    await expect(trialBot.assertCanUseBot(ORG_ID)).rejects.toMatchObject({
      status: 402,
      response: expect.objectContaining({
        code: 'FEATURE_NOT_IN_PLAN',
        requiredPlan: 'SOLO',
      }),
    });

    // 2) Trial já com 2 reuniões -> bloqueia 3ª reunião
    const { service: trialMaxMeetings } = createQuotaService({
      meetings: [
        { source: MeetingSource.MANUAL_UPLOAD, billedMinutes: 10 },
        { source: MeetingSource.MANUAL_UPLOAD, billedMinutes: 15 },
      ],
    });
    await expect(
      trialMaxMeetings.assertCanUploadMeeting(ORG_ID),
    ).rejects.toThrow(PlanLimitException);

    // 3) Trial expirado (>7 dias) -> 402 TRIAL_EXPIRED
    const { service: trialExpired } = createQuotaService({
      org: {
        trialEndsAt: new Date(Date.now() - 60_000),
      },
    });
    await expect(
      trialExpired.assertCanUploadMeeting(ORG_ID),
    ).rejects.toMatchObject({
      status: 402,
      response: expect.objectContaining({ code: 'TRIAL_EXPIRED' }),
    });
  });

  it('SOLO libera até 2h de Bot (120 min) e trava ao atingir a cota', async () => {
    const { service: underLimit } = createQuotaService({
      org: {
        plan: Plan.SOLO,
        subscriptionStatus: SubscriptionStatus.ACTIVE,
        trialEndsAt: null,
      },
      meetings: [{ source: MeetingSource.BOT_MEET, billedMinutes: 60 }],
    });
    await expect(underLimit.assertCanUseBot(ORG_ID)).resolves.toBeUndefined();

    const { service: overLimit } = createQuotaService({
      org: {
        plan: Plan.SOLO,
        subscriptionStatus: SubscriptionStatus.ACTIVE,
        trialEndsAt: null,
      },
      meetings: [{ source: MeetingSource.BOT_ZOOM, billedMinutes: 120 }],
    });
    await expect(overLimit.assertCanUseBot(ORG_ID)).rejects.toMatchObject({
      status: 402,
      response: expect.objectContaining({
        code: 'QUOTA_EXCEEDED',
        requiredPlan: 'STARTER',
      }),
    });
  });

  it('GROWTH libera Coaching e Webhooks enquanto STARTER bloqueia Coaching com requiredPlan GROWTH', async () => {
    const { service: growthSvc } = createQuotaService({
      org: {
        plan: Plan.GROWTH,
        subscriptionStatus: SubscriptionStatus.ACTIVE,
        trialEndsAt: null,
      },
    });
    await expect(
      growthSvc.assertCanUseCoaching(ORG_ID),
    ).resolves.toBeUndefined();
    await expect(
      growthSvc.assertCanUseWebhooks(ORG_ID),
    ).resolves.toBeUndefined();

    const { service: starterSvc } = createQuotaService({
      org: {
        plan: Plan.STARTER,
        subscriptionStatus: SubscriptionStatus.ACTIVE,
        trialEndsAt: null,
      },
    });
    await expect(
      starterSvc.assertCanUseCoaching(ORG_ID),
    ).rejects.toMatchObject({
      status: 402,
      response: expect.objectContaining({
        code: 'FEATURE_NOT_IN_PLAN',
        requiredPlan: 'GROWTH',
      }),
    });
  });

  it('rebalanceamento SCALE (R$ 997 / 40h Bot / R$ 14 hora extra) e Kill-Switch (ORG_PAUSED / COST_CAP_EXCEEDED)', async () => {
    expect(PLAN_CATALOG.SCALE.priceMonthlyBrl).toBe(997);
    expect(PLAN_CATALOG.SCALE.botMinutesPerCycle).toBe(2400);
    expect(PLAN_CATALOG.SCALE.uploadMinutesPerCycle).toBe(7200);
    expect(PLAN_CATALOG.SCALE.extraBotHourPriceBrl).toBe(14);
    expect(PLAN_CATALOG.SCALE.defaultMonthlyCostCapBrlCents).toBe(55000);

    // Organização pausada -> 402 ORG_PAUSED
    const { service: pausedSvc } = createQuotaService({
      org: {
        plan: Plan.GROWTH,
        subscriptionStatus: SubscriptionStatus.ACTIVE,
        processingPaused: true,
        processingPausedReason: 'Kill-switch acionado',
      },
    });
    await expect(
      pausedSvc.assertCanUploadMeeting(ORG_ID),
    ).rejects.toMatchObject({
      status: 402,
      response: expect.objectContaining({ code: 'ORG_PAUSED' }),
    });

    // UsageLedgerService contabiliza custo e aciona kill-switch acima de 110% do teto
    const ledgerCreateMock = vi.fn().mockResolvedValue({});
    const ledgerFindManyMock = vi
      .fn()
      .mockResolvedValue([
        {
          estimatedCostBrlCents: 2000,
          discardedPromisesCount: 1,
          stageTimingsMs: { totalMs: 6000 },
        },
      ]);
    const orgFindUniqueMock = vi.fn().mockResolvedValue({
      id: ORG_ID,
      plan: Plan.TRIAL, // teto R$ 15 (1500c), 110% = 1650c -> 2000c dispara kill-switch
      monthlyCostCapBrlCents: null,
      processingPaused: false,
      currentPeriodStart: null,
      currentPeriodEnd: null,
    });
    const orgUpdateMock = vi.fn().mockResolvedValue({});

    const ledgerPrisma = {
      usageLedger: {
        create: ledgerCreateMock,
        findMany: ledgerFindManyMock,
      },
      organization: {
        findUnique: orgFindUniqueMock,
        update: orgUpdateMock,
      },
    } as unknown as PrismaService;
    const config = { get: vi.fn(() => '5.50') } as unknown as ConfigService;
    const ledgerService = new UsageLedgerService(ledgerPrisma, config);

    const res = await ledgerService.recordUsage({
      organizationId: ORG_ID,
      eventType: UsageEventType.MEETING_ANALYSIS,
      modelId: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
      audioSeconds: 1800,
      inputTokens: 10000,
      outputTokens: 2000,
      discardedPromisesCount: 1,
      checkKillSwitch: true,
    });

    expect(ledgerCreateMock).toHaveBeenCalledTimes(1);
    expect(res.estimatedCostBrlCents).toBeGreaterThan(0);
    expect(res.killSwitchTriggered).toBe(true);
    expect(orgUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: ORG_ID },
        data: expect.objectContaining({ processingPaused: true }),
      }),
    );
  });
});
