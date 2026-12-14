import { BadRequestException } from '@nestjs/common';
import {
  MeetingSource,
  Plan,
  SubscriptionStatus,
} from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  assertPermanentEmailDomain,
  normalizeCanonicalEmail,
} from '../auth/email-anti-abuse.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { toAwsPlanMeta } from './plan-catalog.js';
import { PlanLimitException } from './plan-limit.exception.js';
import { QuotaService } from './quota.service.js';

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
});
