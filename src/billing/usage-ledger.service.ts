import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, UsageEventType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { getPlanDefinition } from './plan-catalog.js';

export interface RecordUsageInput {
  organizationId: string;
  meetingId?: string | null;
  roleplaySessionId?: string | null;
  eventType: UsageEventType;
  modelId?: string | null;
  audioSeconds?: number;
  inputTokens?: number;
  outputTokens?: number;
  stageTimingsMs?: Record<string, number> | null;
  discardedPromisesCount?: number;
  checkKillSwitch?: boolean;
}

export interface CycleObservabilityMetrics {
  cycleCostBrlCents: number;
  avgTotalProcessingMs: number | null;
  totalDiscardedUnverifiedPromises: number;
}

const DEEPGRAM_USD_PER_SECOND = 0.26 / 3600; // ~$0.26/hora Nova-2

function resolveModelRatesUsdPerMillion(modelId: string | null | undefined): {
  inPer1M: number;
  outPer1M: number;
} {
  const low = (modelId ?? '').toLowerCase();
  if (low.includes('claude') || low.includes('sonnet')) {
    return { inPer1M: 3.0, outPer1M: 15.0 };
  }
  if (low.includes('nova-pro')) {
    return { inPer1M: 0.8, outPer1M: 3.2 };
  }
  return { inPer1M: 0.06, outPer1M: 0.24 };
}

@Injectable()
export class UsageLedgerService {
  private readonly logger = new Logger(UsageLedgerService.name);
  private readonly usdToBrlRate: number;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    const rawRate = Number(config.get<string>('USD_TO_BRL_RATE') ?? '5.50');
    this.usdToBrlRate =
      Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 5.5;
  }

  estimateCostCents(params: {
    modelId?: string | null;
    audioSeconds?: number;
    inputTokens?: number;
    outputTokens?: number;
  }): { usdCents: number; brlCents: number } {
    const audioSec = Math.max(0, params.audioSeconds ?? 0);
    const inTok = Math.max(0, params.inputTokens ?? 0);
    const outTok = Math.max(0, params.outputTokens ?? 0);
    const rates = resolveModelRatesUsdPerMillion(params.modelId);

    const sttUsd = audioSec * DEEPGRAM_USD_PER_SECOND;
    const llmUsd =
      (inTok / 1_000_000) * rates.inPer1M +
      (outTok / 1_000_000) * rates.outPer1M;
    const totalUsd = sttUsd + llmUsd;
    const usdCents = Math.round(totalUsd * 100 * 1000) / 1000;
    const brlCents = Math.max(
      totalUsd > 0 ? 1 : 0,
      Math.round(totalUsd * this.usdToBrlRate * 100),
    );
    return { usdCents, brlCents };
  }

  async recordUsage(input: RecordUsageInput): Promise<{
    estimatedCostUsdCents: number;
    estimatedCostBrlCents: number;
    killSwitchTriggered: boolean;
  }> {
    const { usdCents, brlCents } = this.estimateCostCents({
      modelId: input.modelId,
      audioSeconds: input.audioSeconds,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
    });

    await this.prisma.usageLedger.create({
      data: {
        organizationId: input.organizationId,
        meetingId: input.meetingId ?? null,
        roleplaySessionId: input.roleplaySessionId ?? null,
        eventType: input.eventType,
        modelId: input.modelId ?? null,
        audioSeconds: Math.max(0, Math.round(input.audioSeconds ?? 0)),
        inputTokens: Math.max(0, Math.round(input.inputTokens ?? 0)),
        outputTokens: Math.max(0, Math.round(input.outputTokens ?? 0)),
        estimatedCostUsdCents: usdCents,
        estimatedCostBrlCents: brlCents,
        ...(input.stageTimingsMs
          ? {
              stageTimingsMs:
                input.stageTimingsMs as unknown as Prisma.InputJsonValue,
            }
          : {}),
        discardedPromisesCount: Math.max(
          0,
          Math.round(input.discardedPromisesCount ?? 0),
        ),
      },
    });

    let killSwitchTriggered = false;
    if (input.checkKillSwitch) {
      killSwitchTriggered = await this.evaluateKillSwitch(input.organizationId);
    }

    return {
      estimatedCostUsdCents: usdCents,
      estimatedCostBrlCents: brlCents,
      killSwitchTriggered,
    };
  }

  private async evaluateKillSwitch(organizationId: string): Promise<boolean> {
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        id: true,
        plan: true,
        monthlyCostCapBrlCents: true,
        creditMinutesBalance: true,
        creditMinutesExpiresAt: true,
        processingPaused: true,
        currentPeriodStart: true,
        currentPeriodEnd: true,
      },
    });
    if (!org || org.processingPaused) return false;

    const planDef = getPlanDefinition(org.plan);
    const hasValidCredits =
      (org.creditMinutesBalance ?? 0) > 0 &&
      (!org.creditMinutesExpiresAt ||
        org.creditMinutesExpiresAt.getTime() > Date.now());
    const baseCapCents =
      org.monthlyCostCapBrlCents ?? planDef.defaultMonthlyCostCapBrlCents;
    const capCents =
      hasValidCredits && planDef.code === 'TRIAL'
        ? Math.max(baseCapCents, 35_000)
        : baseCapCents;
    const hardStopCents = Math.round(capCents * 1.1);

    const metrics = await this.getCycleObservability(
      organizationId,
      org.currentPeriodStart,
      org.currentPeriodEnd,
    );

    if (metrics.cycleCostBrlCents > hardStopCents) {
      const reason = `Kill-switch automático acionado: custo do ciclo (R$ ${(metrics.cycleCostBrlCents / 100).toFixed(2)}) ultrapassou 110% do teto (R$ ${(capCents / 100).toFixed(2)}).`;
      await this.prisma.organization.update({
        where: { id: organizationId },
        data: {
          processingPaused: true,
          processingPausedReason: reason,
        },
      });
      this.logger.warn(`[Kill-Switch] orgId=${organizationId} | ${reason}`);
      return true;
    }

    return false;
  }

  async getCycleObservability(
    organizationId: string,
    periodStart?: Date | null,
    periodEnd?: Date | null,
  ): Promise<CycleObservabilityMetrics> {
    const now = new Date();
    const start =
      periodStart ??
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0));
    const end =
      periodEnd ??
      new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0),
      );

    const rows = await this.prisma.usageLedger.findMany({
      where: {
        organizationId,
        createdAt: { gte: start, lt: end },
      },
      select: {
        estimatedCostBrlCents: true,
        discardedPromisesCount: true,
        stageTimingsMs: true,
      },
    });

    let cycleCostBrlCents = 0;
    let totalDiscardedUnverifiedPromises = 0;
    const totalMsSamples: number[] = [];

    for (const row of rows) {
      cycleCostBrlCents += row.estimatedCostBrlCents;
      totalDiscardedUnverifiedPromises += row.discardedPromisesCount;
      if (
        row.stageTimingsMs &&
        typeof row.stageTimingsMs === 'object' &&
        !Array.isArray(row.stageTimingsMs)
      ) {
        const tm = (row.stageTimingsMs as Record<string, unknown>).totalMs;
        if (typeof tm === 'number' && Number.isFinite(tm) && tm > 0) {
          totalMsSamples.push(tm);
        }
      }
    }

    const avgTotalProcessingMs =
      totalMsSamples.length > 0
        ? Math.round(
            totalMsSamples.reduce((a, b) => a + b, 0) / totalMsSamples.length,
          )
        : null;

    return {
      cycleCostBrlCents,
      avgTotalProcessingMs,
      totalDiscardedUnverifiedPromises,
    };
  }
}
