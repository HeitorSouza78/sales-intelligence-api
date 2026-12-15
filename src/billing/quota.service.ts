import { Injectable, NotFoundException } from '@nestjs/common';
import {
  MeetingSource,
  MeetingStatus,
  SubscriptionStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  type CanonicalPlanCode,
  getPlanDefinition,
  normalizePlanCode,
  type PaidPlanCode,
  type PlanDefinition,
} from './plan-catalog.js';
import { PlanLimitException } from './plan-limit.exception.js';

export interface OrganizationUsageSnapshot {
  organizationId: string;
  plan: CanonicalPlanCode;
  planDefinition: PlanDefinition;
  subscriptionStatus: SubscriptionStatus;
  trialEndsAt: Date | null;
  trialDaysRemaining: number | null;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  stripeCustomerId: string | null;
  monthlyCostCapBrlCents: number | null;
  costCapBrlCents: number;
  cycleCostBrlCents: number;
  processingPaused: boolean;
  processingPausedReason: string | null;
  retentionDays: number;
  recordingConsentPolicyAcceptedAt: Date | null;
  uploadMinutesUsed: number;
  botMinutesUsed: number;
  meetingsCountUsed: number;
  roleplaySessionsUsed: number;
  seatsUsed: number;
}

const UPLOAD_SOURCES: MeetingSource[] = [
  MeetingSource.MANUAL_UPLOAD,
  MeetingSource.EXTERNAL_URL,
  MeetingSource.AUDIO_UPLOAD,
  MeetingSource.WHATSAPP_AUDIO,
  MeetingSource.PHONE_CALL_AUDIO,
];

const BOT_SOURCES: MeetingSource[] = [
  MeetingSource.BOT_MEET,
  MeetingSource.BOT_ZOOM,
  MeetingSource.BOT_TEAMS,
];

const MS_PER_DAY = 24 * 60 * 60 * 1000;

@Injectable()
export class QuotaService {
  constructor(private readonly prisma: PrismaService) {}

  async getOrganizationUsage(
    organizationId: string,
  ): Promise<OrganizationUsageSnapshot> {
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        id: true,
        plan: true,
        subscriptionStatus: true,
        trialEndsAt: true,
        stripeCustomerId: true,
        currentPeriodStart: true,
        currentPeriodEnd: true,
        cancelAtPeriodEnd: true,
        monthlyCostCapBrlCents: true,
        processingPaused: true,
        processingPausedReason: true,
        retentionDays: true,
        recordingConsentPolicyAcceptedAt: true,
      },
    });

    if (!org) {
      throw new NotFoundException('Organização não encontrada.');
    }

    const planCode = normalizePlanCode(org.plan);
    const planDef = getPlanDefinition(planCode);
    const now = new Date();

    // Determina a janela ativa de consumo:
    // - TRIAL: janela total da conta (sem reset mensal)
    // - Planos pagos: currentPeriodStart..currentPeriodEnd ou mês calendário UTC corrente
    let periodStart: Date | undefined;
    let periodEnd: Date | undefined;
    if (planCode !== 'TRIAL') {
      if (org.currentPeriodStart && org.currentPeriodEnd) {
        periodStart = org.currentPeriodStart;
        periodEnd = org.currentPeriodEnd;
      } else {
        periodStart = new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0),
        );
        periodEnd = new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0),
        );
      }
    }

    const dateFilter =
      periodStart && periodEnd
        ? { gte: periodStart, lt: periodEnd }
        : undefined;

    const [meetings, roleplayCount, usersCount, pendingInvitesCount, ledgerRows] =
      await Promise.all([
        this.prisma.meeting.findMany({
          where: {
            organizationId,
            isDemo: false,
            status: { not: MeetingStatus.FAILED },
            ...(dateFilter ? { createdAt: dateFilter } : {}),
          },
          select: {
            source: true,
            billedMinutes: true,
          },
        }),
        this.prisma.roleplaySession.count({
          where: {
            organizationId,
            ...(dateFilter ? { createdAt: dateFilter } : {}),
          },
        }),
        this.prisma.user.count({
          where: { organizationId },
        }),
        this.prisma.organizationInvite.count({
          where: {
            organizationId,
            acceptedAt: null,
            expiresAt: { gt: now },
          },
        }),
        this.prisma.usageLedger
          ? this.prisma.usageLedger.findMany({
              where: {
                organizationId,
                ...(dateFilter ? { createdAt: dateFilter } : {}),
              },
              select: { estimatedCostBrlCents: true },
            })
          : Promise.resolve([]),
      ]);

    const cycleCostBrlCents = ledgerRows.reduce(
      (sum, row) => sum + (row.estimatedCostBrlCents ?? 0),
      0,
    );
    const costCapBrlCents =
      org.monthlyCostCapBrlCents ?? planDef.defaultMonthlyCostCapBrlCents;

    let uploadMinutesUsed = 0;
    let botMinutesUsed = 0;
    for (const m of meetings) {
      const mins = Math.max(0, m.billedMinutes ?? 0);
      if (BOT_SOURCES.includes(m.source)) {
        botMinutesUsed += mins;
      } else if (UPLOAD_SOURCES.includes(m.source)) {
        uploadMinutesUsed += mins;
      }
    }

    let trialDaysRemaining: number | null = null;
    if (planCode === 'TRIAL' && org.trialEndsAt) {
      const diffMs = org.trialEndsAt.getTime() - now.getTime();
      trialDaysRemaining = Math.max(0, Math.ceil(diffMs / MS_PER_DAY));
    }

    return {
      organizationId: org.id,
      plan: planCode,
      planDefinition: planDef,
      subscriptionStatus: org.subscriptionStatus,
      trialEndsAt: org.trialEndsAt,
      trialDaysRemaining,
      currentPeriodStart: periodStart ?? null,
      currentPeriodEnd: periodEnd ?? null,
      cancelAtPeriodEnd: org.cancelAtPeriodEnd,
      stripeCustomerId: org.stripeCustomerId,
      monthlyCostCapBrlCents: org.monthlyCostCapBrlCents ?? null,
      costCapBrlCents,
      cycleCostBrlCents,
      processingPaused: Boolean(org.processingPaused),
      processingPausedReason: org.processingPausedReason ?? null,
      retentionDays: org.retentionDays ?? 90,
      recordingConsentPolicyAcceptedAt:
        org.recordingConsentPolicyAcceptedAt ?? null,
      uploadMinutesUsed,
      botMinutesUsed,
      meetingsCountUsed: meetings.length,
      roleplaySessionsUsed: roleplayCount,
      seatsUsed: usersCount + pendingInvitesCount,
    };
  }

  private assertActiveSubscription(snapshot: OrganizationUsageSnapshot): void {
    const now = Date.now();
    if (snapshot.processingPaused) {
      throw new PlanLimitException({
        code: 'ORG_PAUSED',
        message:
          snapshot.processingPausedReason ||
          'O processamento de IA desta organização está temporariamente pausado por proteção financeira. Entre em contato com o suporte ou faça upgrade.',
        currentPlan: snapshot.plan,
        requiredPlan: this.nextPlanForUpgrade(snapshot.plan),
      });
    }

    if (
      snapshot.costCapBrlCents > 0 &&
      snapshot.cycleCostBrlCents >= snapshot.costCapBrlCents
    ) {
      throw new PlanLimitException({
        code: 'COST_CAP_EXCEEDED',
        message: `O teto mensal de proteção financeira (R$ ${(snapshot.costCapBrlCents / 100).toFixed(2)}) do plano ${snapshot.planDefinition.name} foi atingido neste ciclo.`,
        currentPlan: snapshot.plan,
        requiredPlan: this.nextPlanForUpgrade(snapshot.plan),
      });
    }

    if (
      snapshot.subscriptionStatus === SubscriptionStatus.CANCELED ||
      snapshot.subscriptionStatus === SubscriptionStatus.EXPIRED
    ) {
      throw new PlanLimitException({
        code: 'TRIAL_EXPIRED',
        message:
          'Sua assinatura está encerrada ou expirada. Escolha um plano para continuar analisando reuniões.',
        currentPlan: snapshot.plan,
        requiredPlan: 'SOLO',
      });
    }

    if (
      snapshot.plan === 'TRIAL' &&
      snapshot.trialEndsAt &&
      snapshot.trialEndsAt.getTime() <= now
    ) {
      throw new PlanLimitException({
        code: 'TRIAL_EXPIRED',
        message:
          'Seu período de teste gratuito de 7 dias expirou. Faça upgrade para continuar usando a plataforma.',
        currentPlan: snapshot.plan,
        requiredPlan: 'SOLO',
      });
    }
  }

  private nextPlanForUpgrade(current: CanonicalPlanCode): PaidPlanCode {
    switch (current) {
      case 'TRIAL':
        return 'SOLO';
      case 'SOLO':
        return 'STARTER';
      case 'STARTER':
        return 'GROWTH';
      default:
        return 'SCALE';
    }
  }

  async assertCanUploadMeeting(organizationId: string): Promise<void> {
    const snapshot = await this.getOrganizationUsage(organizationId);
    this.assertActiveSubscription(snapshot);

    const { planDefinition } = snapshot;
    if (
      typeof planDefinition.maxMeetingsTotal === 'number' &&
      snapshot.meetingsCountUsed >= planDefinition.maxMeetingsTotal
    ) {
      throw new PlanLimitException({
        code: 'QUOTA_EXCEEDED',
        message: `Você atingiu o limite de ${planDefinition.maxMeetingsTotal} reuniões do ${planDefinition.name}. Faça upgrade para continuar enviando gravações.`,
        currentPlan: snapshot.plan,
        requiredPlan: 'SOLO',
      });
    }

    if (snapshot.uploadMinutesUsed >= planDefinition.uploadMinutesPerCycle) {
      throw new PlanLimitException({
        code: 'QUOTA_EXCEEDED',
        message: `Você atingiu a franquia de ${Math.round(planDefinition.uploadMinutesPerCycle / 60)}h de Upload/Link MP4 do plano ${planDefinition.name} neste ciclo.`,
        currentPlan: snapshot.plan,
        requiredPlan: this.nextPlanForUpgrade(snapshot.plan),
      });
    }
  }

  async assertCanUseBot(organizationId: string): Promise<void> {
    const snapshot = await this.getOrganizationUsage(organizationId);
    this.assertActiveSubscription(snapshot);

    if (!snapshot.planDefinition.features.bot) {
      throw new PlanLimitException({
        code: 'FEATURE_NOT_IN_PLAN',
        message:
          'O Bot automático para Google Meet, Zoom e Teams está disponível a partir do plano Solo.',
        currentPlan: snapshot.plan,
        requiredPlan: 'SOLO',
      });
    }

    if (snapshot.botMinutesUsed >= snapshot.planDefinition.botMinutesPerCycle) {
      throw new PlanLimitException({
        code: 'QUOTA_EXCEEDED',
        message: `Você atingiu a franquia de ${Math.round(snapshot.planDefinition.botMinutesPerCycle / 60)}h de Bot automático do plano ${snapshot.planDefinition.name} neste ciclo.`,
        currentPlan: snapshot.plan,
        requiredPlan: this.nextPlanForUpgrade(snapshot.plan),
      });
    }
  }

  async assertCanUseCalendar(organizationId: string): Promise<void> {
    const snapshot = await this.getOrganizationUsage(organizationId);
    this.assertActiveSubscription(snapshot);

    if (!snapshot.planDefinition.features.calendar) {
      throw new PlanLimitException({
        code: 'FEATURE_NOT_IN_PLAN',
        message:
          'A sincronização automática com Google Calendar está disponível a partir do plano Starter Equipe.',
        currentPlan: snapshot.plan,
        requiredPlan: 'STARTER',
      });
    }
  }

  async assertCanInviteMember(organizationId: string): Promise<void> {
    const snapshot = await this.getOrganizationUsage(organizationId);
    this.assertActiveSubscription(snapshot);

    if (!snapshot.planDefinition.features.team) {
      throw new PlanLimitException({
        code: 'FEATURE_NOT_IN_PLAN',
        message:
          'O convite de vendedores para a equipe está disponível a partir do plano Starter Equipe.',
        currentPlan: snapshot.plan,
        requiredPlan: 'STARTER',
      });
    }

    if (snapshot.seatsUsed >= snapshot.planDefinition.maxUsers) {
      throw new PlanLimitException({
        code: 'SEAT_LIMIT_REACHED',
        message: `Sua organização atingiu o limite de ${snapshot.planDefinition.maxUsers} usuário(s) do plano ${snapshot.planDefinition.name}.`,
        currentPlan: snapshot.plan,
        requiredPlan: this.nextPlanForUpgrade(snapshot.plan),
      });
    }
  }

  async assertCanUseCoaching(organizationId: string): Promise<void> {
    const snapshot = await this.getOrganizationUsage(organizationId);
    this.assertActiveSubscription(snapshot);

    if (!snapshot.planDefinition.features.coaching) {
      throw new PlanLimitException({
        code: 'FEATURE_NOT_IN_PLAN',
        message:
          'O Dashboard de Coaching da Equipe está disponível a partir do plano Growth.',
        currentPlan: snapshot.plan,
        requiredPlan: 'GROWTH',
      });
    }
  }

  async assertCanUseWebhooks(organizationId: string): Promise<void> {
    const snapshot = await this.getOrganizationUsage(organizationId);
    this.assertActiveSubscription(snapshot);

    if (!snapshot.planDefinition.features.webhooks) {
      throw new PlanLimitException({
        code: 'FEATURE_NOT_IN_PLAN',
        message:
          'Os Outbound Webhooks para CRM/Slack/Zapier estão disponíveis a partir do plano Growth.',
        currentPlan: snapshot.plan,
        requiredPlan: 'GROWTH',
      });
    }
  }

  async assertCanUseCrmSync(organizationId: string): Promise<void> {
    const snapshot = await this.getOrganizationUsage(organizationId);
    this.assertActiveSubscription(snapshot);

    if (!snapshot.planDefinition.features.crmSync) {
      throw new PlanLimitException({
        code: 'FEATURE_NOT_IN_PLAN',
        message:
          'A sincronização nativa com CRM (Pipedrive / escrita automática com 1 toque) está disponível a partir do plano Growth.',
        currentPlan: snapshot.plan,
        requiredPlan: 'GROWTH',
      });
    }
  }

  async assertCanStartRoleplay(organizationId: string): Promise<void> {
    const snapshot = await this.getOrganizationUsage(organizationId);
    this.assertActiveSubscription(snapshot);

    if (
      snapshot.roleplaySessionsUsed >=
      snapshot.planDefinition.roleplaySessionsPerCycle
    ) {
      throw new PlanLimitException({
        code: 'QUOTA_EXCEEDED',
        message: `Você atingiu o limite de ${snapshot.planDefinition.roleplaySessionsPerCycle} simulações de Roleplay IA do plano ${snapshot.planDefinition.name} neste ciclo.`,
        currentPlan: snapshot.plan,
        requiredPlan: this.nextPlanForUpgrade(snapshot.plan),
      });
    }
  }
}
