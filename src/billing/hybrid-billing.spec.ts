import { describe, it, expect, vi } from 'vitest';
import {
  CreditLedgerType,
  MeetingSource,
  Plan,
  SubscriptionStatus,
} from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { QuotaService } from './quota.service';
import { BillingService } from './billing.service';
import { UsageLedgerService } from './usage-ledger.service';
import { PrismaService } from '../prisma/prisma.service';

const ORG_ID = 'org-oitiva-hybrid-1';

function buildQuotaMock(opts?: {
  org?: Record<string, unknown>;
  meetings?: Array<{
    source: MeetingSource;
    billedMinutes: number | null;
    duration?: number | null;
  }>;
}) {
  const org = {
    id: ORG_ID,
    name: 'Silva & Associados',
    plan: Plan.TRIAL,
    subscriptionStatus: SubscriptionStatus.EXPIRED,
    trialEndsAt: new Date(Date.now() - 86_400_000), // expirado ontem
    currentPeriodStart: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    processingPaused: false,
    processingPausedReason: null,
    monthlyCostCapBrlCents: null,
    creditMinutesBalance: 0,
    creditMinutesExpiresAt: null,
    ...opts?.org,
  };

  const updateOrg = vi.fn().mockResolvedValue({});
  const createLedger = vi.fn().mockResolvedValue({});

  const txMock = {
    organization: {
      findUnique: vi.fn().mockResolvedValue(org),
      update: updateOrg,
    },
    creditLedger: { create: createLedger },
  };

  const prisma = {
    organization: {
      findUnique: vi.fn().mockResolvedValue(org),
      update: updateOrg,
    },
    user: {
      count: vi.fn().mockResolvedValue(1),
    },
    organizationInvite: {
      count: vi.fn().mockResolvedValue(0),
    },
    meeting: {
      findMany: vi.fn().mockResolvedValue(opts?.meetings ?? []),
      count: vi.fn().mockResolvedValue(opts?.meetings?.length ?? 0),
    },
    roleplaySession: {
      count: vi.fn().mockResolvedValue(0),
    },
    usageLedger: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    $transaction: vi.fn((fn: (tx: typeof txMock) => Promise<unknown>) =>
      fn(txMock),
    ),
  } as unknown as PrismaService;

  const service = new QuotaService(prisma);
  return { service, prisma, updateOrg, createLedger };
}

describe('Cobrança Híbrida Oitiva (QuotaService + BillingService)', () => {
  it('permite upload usando saldo de créditos pré-pagos válidos mesmo com Trial expirado', async () => {
    const { service } = buildQuotaMock({
      org: {
        plan: Plan.TRIAL,
        subscriptionStatus: SubscriptionStatus.EXPIRED,
        trialEndsAt: new Date(Date.now() - 2 * 86_400_000),
        creditMinutesBalance: 300,
        creditMinutesExpiresAt: new Date(Date.now() + 300 * 86_400_000),
      },
      meetings: [
        { source: MeetingSource.MANUAL_UPLOAD, billedMinutes: 120 },
      ],
    });

    await expect(service.assertCanUploadMeeting(ORG_ID)).resolves.toBeUndefined();
  });

  it('bloqueia upload com 402 quando Trial expirou e créditos estão expirados ou zerados', async () => {
    const { service: expiredCredits } = buildQuotaMock({
      org: {
        plan: Plan.TRIAL,
        subscriptionStatus: SubscriptionStatus.EXPIRED,
        trialEndsAt: new Date(Date.now() - 2 * 86_400_000),
        creditMinutesBalance: 300,
        creditMinutesExpiresAt: new Date(Date.now() - 3600_000), // expirado
      },
    });

    await expect(
      expiredCredits.assertCanUploadMeeting(ORG_ID),
    ).rejects.toMatchObject({
      status: 402,
      response: expect.objectContaining({ code: 'TRIAL_EXPIRED' }),
    });
  });

  it('permite excedente na assinatura Escritório (GROWTH) quando há créditos pré-pagos válidos e debita apenas o excedente', async () => {
    const { service, updateOrg, createLedger } = buildQuotaMock({
      org: {
        plan: Plan.GROWTH,
        subscriptionStatus: SubscriptionStatus.ACTIVE,
        trialEndsAt: null,
        creditMinutesBalance: 600,
        creditMinutesExpiresAt: new Date(Date.now() + 180 * 86_400_000),
      },
      meetings: [
        { source: MeetingSource.AUDIO_UPLOAD, billedMinutes: 3020 }, // 20 min além dos 3000 do plano
      ],
    });

    // Upload liberado porque há 600 min em créditos pré-pagos
    await expect(service.assertCanUploadMeeting(ORG_ID)).resolves.toBeUndefined();

    // Debita 20 min excedentes dos créditos pré-pagos e grava CreditLedger USAGE_DEBIT
    const result = await service.debitCreditMinutesIfNeeded({
      organizationId: ORG_ID,
      meetingId: 'meeting-overage-1',
      billedMinutes: 60,
    });

    expect(result.debitedMinutes).toBe(20);
    expect(result.balanceAfter).toBe(580);
    expect(updateOrg).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: ORG_ID },
        data: { creditMinutesBalance: 580 },
      }),
    );
    expect(createLedger).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: ORG_ID,
          type: CreditLedgerType.USAGE_DEBIT,
          minutesDelta: -20,
          balanceAfter: 580,
          meetingId: 'meeting-overage-1',
        }),
      }),
    );
  });

  it('não debita créditos pré-pagos enquanto houver franquia mensal disponível', async () => {
    const { service, updateOrg, createLedger } = buildQuotaMock({
      org: {
        plan: Plan.GROWTH,
        subscriptionStatus: SubscriptionStatus.ACTIVE,
        creditMinutesBalance: 300,
        creditMinutesExpiresAt: new Date(Date.now() + 180 * 86_400_000),
      },
      meetings: [
        { source: MeetingSource.AUDIO_UPLOAD, billedMinutes: 120 },
      ],
    });

    const result = await service.debitCreditMinutesIfNeeded({
      organizationId: ORG_ID,
      meetingId: 'meeting-within-plan-1',
      billedMinutes: 45,
    });

    expect(result.debitedMinutes).toBe(0);
    expect(result.balanceAfter).toBe(300);
    expect(updateOrg).not.toHaveBeenCalled();
    expect(createLedger).not.toHaveBeenCalled();
  });

  it('BillingService bloqueia TOPUP_10H para quem não tem assinatura ativa', async () => {
    const prisma = {
      organization: {
        findUnique: vi.fn().mockResolvedValue({
          id: ORG_ID,
          name: 'Advogado Solo',
          plan: Plan.TRIAL,
          subscriptionStatus: SubscriptionStatus.TRIALING,
          stripeCustomerId: 'cus_123',
        }),
      },
    } as unknown as PrismaService;

    const config = {
      get: vi.fn((key: string) => {
        if (key === 'STRIPE_SECRET_KEY') return 'sk_test_fake_123';
        if (key === 'STRIPE_PRICE_TOPUP_10H') return 'price_topup_10h';
        if (key === 'FRONTEND_URL') return 'http://localhost:5173';
        return undefined;
      }),
    } as unknown as ConfigService;

    const quotaService = {} as QuotaService;
    const usageLedger = {} as UsageLedgerService;
    const billingService = new BillingService(
      prisma,
      quotaService,
      config,
      usageLedger,
    );

    await expect(
      billingService.createCreditPackCheckoutSession(
        {
          id: 'user-1',
          organizationId: ORG_ID,
          role: 'MANAGER',
        },
        'TOPUP_10H',
      ),
    ).rejects.toThrow(/assinatura mensal ativa/i);
  });

  it('Webhook Stripe de CREDIT_PACK é 100% idempotente por stripeSessionId', async () => {
    const existingSessionIds = new Set<string>();
    let currentBalance = 0;

    const prisma = {
      creditLedger: {
        findUnique: vi.fn(({ where }: { where: { stripeSessionId: string } }) =>
          Promise.resolve(
            existingSessionIds.has(where.stripeSessionId)
              ? { id: 'ledger-existing' }
              : null,
          ),
        ),
        create: vi.fn(
          ({
            data,
          }: {
            data: { stripeSessionId: string; minutesDelta: number };
          }) => {
            existingSessionIds.add(data.stripeSessionId);
            return Promise.resolve({ id: 'ledger-new', ...data });
          },
        ),
      },
      organization: {
        findUnique: vi.fn(() =>
          Promise.resolve({
            id: ORG_ID,
            creditMinutesBalance: currentBalance,
            creditMinutesExpiresAt: null,
          }),
        ),
        update: vi.fn(
          ({ data }: { data: { creditMinutesBalance: number } }) => {
            currentBalance = data.creditMinutesBalance;
            return Promise.resolve({
              id: ORG_ID,
              creditMinutesBalance: currentBalance,
            });
          },
        ),
      },
      $transaction: vi.fn((fn: (tx: unknown) => Promise<unknown>) =>
        fn(prisma),
      ),
    } as unknown as PrismaService;

    const config = {
      get: vi.fn(() => undefined),
    } as unknown as ConfigService;

    const billingService = new BillingService(
      prisma,
      {} as QuotaService,
      config,
      {} as UsageLedgerService,
    );

    const fakeSession = {
      id: 'cs_test_pack_5h_001',
      mode: 'payment',
      payment_status: 'paid',
      customer: 'cus_oitiva_1',
      metadata: {
        checkoutKind: 'CREDIT_PACK',
        organizationId: ORG_ID,
        packKey: 'PACK_5H',
      },
    };

    // Primeiro disparo credita 300 minutos
    await (
      billingService as unknown as {
        handleCheckoutCompleted: (s: unknown) => Promise<void>;
      }
    ).handleCheckoutCompleted(fakeSession);
    expect(currentBalance).toBe(300);

    // Segundo disparo com o mesmo stripeSessionId deve ser ignorado
    await (
      billingService as unknown as {
        handleCheckoutCompleted: (s: unknown) => Promise<void>;
      }
    ).handleCheckoutCompleted(fakeSession);
    expect(currentBalance).toBe(300);
    expect(prisma.creditLedger.create).toHaveBeenCalledTimes(1);
  });
});
