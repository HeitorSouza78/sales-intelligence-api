import { randomUUID } from 'node:crypto';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CrmConnectionStatus,
  Prisma,
  ProposedActionStatus,
  ProposedActionType,
} from '@prisma/client';
import { CrmRateLimitError } from '../crm/adapters/crm-adapter.interface.js';
import { CrmService } from '../crm/crm.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

export interface ClaimedActionRow {
  id: string;
  organizationId: string;
  meetingId: string;
  userId: string;
  crmConnectionId: string | null;
  type: ProposedActionType;
  title: string;
  targetDealId: string | null;
  targetDealTitle: string | null;
  payload: Prisma.JsonValue;
  attempts: number;
  maxAttempts: number;
}

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_BATCH_SIZE = 10;
const MAX_ERROR_LENGTH = 500;
const BACKOFF_STEPS_MS = [15_000, 60_000, 300_000, 900_000];

function truncateError(raw: string | null | undefined): string {
  const cleaned = (raw ?? 'Erro desconhecido ao executar ação.').trim();
  if (cleaned.length <= MAX_ERROR_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_ERROR_LENGTH - 3)}...`;
}

function computeActionBackoffMs(attempts: number): number {
  const idx = Math.min(
    BACKOFF_STEPS_MS.length - 1,
    Math.max(0, attempts - 1),
  );
  return BACKOFF_STEPS_MS[idx];
}

function asRecord(val: Prisma.JsonValue | null | undefined): Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return {};
  return val as Record<string, unknown>;
}

@Injectable()
export class ActionExecutionWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ActionExecutionWorker.name);
  private readonly pollIntervalMs: number;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private soonTimer: ReturnType<typeof setTimeout> | null = null;
  private isProcessing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly crmService: CrmService,
    @Optional() config?: ConfigService,
  ) {
    const rawInterval =
      config?.get<string>('ACTION_WORKER_INTERVAL_MS') ??
      process.env.ACTION_WORKER_INTERVAL_MS;
    const parsed = rawInterval ? Number.parseInt(rawInterval, 10) : NaN;
    this.pollIntervalMs =
      Number.isFinite(parsed) && parsed >= 1000
        ? parsed
        : DEFAULT_POLL_INTERVAL_MS;
  }

  onModuleInit(): void {
    if (
      process.env.NODE_ENV === 'test' ||
      process.env.VITEST === 'true' ||
      process.env.ENABLE_LEGACY_SALES_WORKERS !== 'true'
    ) {
      return;
    }
    this.pollTimer = setInterval(() => {
      void this.processBatch().catch((err) => {
        this.logger.warn(
          `Falha no ciclo periódico do ActionExecutionWorker: ${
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

  triggerSoon(): void {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
      return;
    }
    if (this.soonTimer) return;
    this.soonTimer = setTimeout(() => {
      this.soonTimer = null;
      void this.processBatch().catch((err) => {
        this.logger.warn(
          `Falha no disparo imediato do ActionExecutionWorker: ${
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
        await this.executeClaimedRow(row);
      }

      return claimed.length;
    } finally {
      this.isProcessing = false;
    }
  }

  private async claimBatch(limit: number): Promise<ClaimedActionRow[]> {
    return this.prisma.$queryRaw<ClaimedActionRow[]>`
      WITH claimed AS (
        SELECT pa."id"
        FROM "proposed_actions" pa
        WHERE (
          pa."status" = 'APPROVED'::"ProposedActionStatus"
          AND (pa."nextAttemptAt" IS NULL OR pa."nextAttemptAt" <= NOW())
        ) OR (
          pa."status" = 'EXECUTING'::"ProposedActionStatus"
          AND pa."updatedAt" < NOW() - INTERVAL '2 minutes'
        )
        ORDER BY COALESCE(pa."nextAttemptAt", pa."approvedAt", pa."createdAt") ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "proposed_actions" pa
      SET
        "status" = 'EXECUTING'::"ProposedActionStatus",
        "attempts" = pa."attempts" + 1,
        "updatedAt" = NOW()
      FROM claimed
      WHERE pa."id" = claimed."id"
      RETURNING
        pa."id",
        pa."organizationId",
        pa."meetingId",
        pa."userId",
        pa."crmConnectionId",
        pa."type",
        pa."title",
        pa."targetDealId",
        pa."targetDealTitle",
        pa."payload",
        pa."attempts",
        pa."maxAttempts"
    `;
  }

  async executeClaimedRow(row: ClaimedActionRow): Promise<void> {
    const payload = asRecord(row.payload);

    await this.prisma.actionAuditLog.create({
      data: {
        organizationId: row.organizationId,
        actionId: row.id,
        fromStatus: ProposedActionStatus.APPROVED,
        toStatus: ProposedActionStatus.EXECUTING,
        actorType: 'WORKER',
        details: { attempt: row.attempts } as Prisma.InputJsonValue,
      },
    });

    // Rascunho de e-mail não exige chamada a CRM externo
    if (row.type === ProposedActionType.FOLLOWUP_EMAIL_DRAFT) {
      const externalResourceId = `draft_${randomUUID().slice(0, 12)}`;
      await this.prisma.$transaction(async (tx) => {
        await tx.proposedAction.update({
          where: { id: row.id },
          data: {
            status: ProposedActionStatus.EXECUTED,
            externalResourceId,
            executedInDryRun: false,
            executedAt: new Date(),
            lastError: null,
          },
        });
        await tx.actionAuditLog.create({
          data: {
            organizationId: row.organizationId,
            actionId: row.id,
            fromStatus: ProposedActionStatus.EXECUTING,
            toStatus: ProposedActionStatus.EXECUTED,
            actorType: 'WORKER',
            details: { externalResourceId, draftReady: true } as Prisma.InputJsonValue,
          },
        });
      });
      return;
    }

    try {
      const connection = row.crmConnectionId
        ? await this.prisma.crmConnection.findFirst({
            where: {
              id: row.crmConnectionId,
              organizationId: row.organizationId,
              status: CrmConnectionStatus.CONNECTED,
            },
          })
        : await this.crmService.getActiveConnectionRecord(row.organizationId);

      if (!connection || connection.status !== CrmConnectionStatus.CONNECTED) {
        throw new Error(
          'Nenhuma conexão CRM ativa encontrada para executar esta ação.',
        );
      }

      if (!row.targetDealId) {
        throw new Error(
          'Negócio (Deal) alvo não selecionado para sincronização no CRM.',
        );
      }

      const ctx = await this.crmService.buildExecutionContext(connection.id);
      const adapter = this.crmService.getAdapter(connection.provider);

      let externalResourceId: string;
      let previousState: Record<string, unknown> | null = null;
      const executedInDryRun = ctx.dryRun;

      if (ctx.dryRun) {
        externalResourceId = `dryrun_${randomUUID().slice(0, 12)}`;
        if (row.type === ProposedActionType.CRM_UPDATE_DEAL) {
          previousState = {
            stage_id:
              typeof payload.previousStageId === 'string'
                ? payload.previousStageId
                : 'stage-previous',
          };
        }
      } else {
        switch (row.type) {
          case ProposedActionType.CRM_CREATE_NOTE: {
            const content =
              typeof payload.content === 'string' && payload.content.trim()
                ? payload.content.trim()
                : row.title;
            const res = await adapter.createNote(ctx, {
              dealId: row.targetDealId,
              content,
            });
            externalResourceId = res.externalResourceId;
            break;
          }

          case ProposedActionType.CRM_CREATE_TASK:
          case ProposedActionType.NEXT_MEETING_TASK: {
            const subject =
              typeof payload.subject === 'string' && payload.subject.trim()
                ? payload.subject.trim()
                : row.title;
            const note =
              typeof payload.note === 'string' ? payload.note : undefined;
            const dueDate =
              typeof payload.dueDate === 'string' ? payload.dueDate : undefined;
            const type =
              typeof payload.activityType === 'string'
                ? payload.activityType
                : 'task';
            const res = await adapter.createTask(ctx, {
              dealId: row.targetDealId,
              subject,
              note,
              dueDate,
              type,
            });
            externalResourceId = res.externalResourceId;
            break;
          }

          case ProposedActionType.CRM_UPDATE_DEAL: {
            const stageId =
              typeof payload.stageId === 'string' ? payload.stageId : undefined;
            const value =
              typeof payload.value === 'number' ? payload.value : undefined;
            const res = await adapter.updateDeal(ctx, {
              dealId: row.targetDealId,
              stageId,
              value,
            });
            externalResourceId = res.externalResourceId;
            previousState = res.previousState;
            break;
          }

          default:
            throw new Error(`Tipo de ação não suportado: ${String(row.type)}`);
        }
      }

      const now = new Date();
      await this.prisma.$transaction(async (tx) => {
        await tx.proposedAction.update({
          where: { id: row.id },
          data: {
            crmConnectionId: connection.id,
            status: ProposedActionStatus.EXECUTED,
            externalResourceId,
            ...(previousState
              ? { previousState: previousState as Prisma.InputJsonValue }
              : {}),
            executedInDryRun,
            executedAt: now,
            lastError: null,
          },
        });
        await tx.crmConnection.update({
          where: { id: connection.id },
          data: { lastSyncedAt: now, lastError: null },
        });
        await tx.actionAuditLog.create({
          data: {
            organizationId: row.organizationId,
            actionId: row.id,
            fromStatus: ProposedActionStatus.EXECUTING,
            toStatus: ProposedActionStatus.EXECUTED,
            actorType: 'WORKER',
            details: {
              provider: connection.provider,
              dryRun: executedInDryRun,
              externalResourceId,
              targetDealId: row.targetDealId,
            } as Prisma.InputJsonValue,
          },
        });
      });
    } catch (error) {
      const errMsg = truncateError(
        error instanceof Error ? error.message : String(error),
      );

      if (
        error instanceof CrmRateLimitError &&
        row.attempts < row.maxAttempts
      ) {
        const nextAttemptAt = new Date(
          Date.now() + error.retryAfterSeconds * 1000,
        );
        await this.prisma.$transaction(async (tx) => {
          await tx.proposedAction.update({
            where: { id: row.id },
            data: {
              status: ProposedActionStatus.APPROVED,
              nextAttemptAt,
              lastError: errMsg,
            },
          });
          await tx.actionAuditLog.create({
            data: {
              organizationId: row.organizationId,
              actionId: row.id,
              fromStatus: ProposedActionStatus.EXECUTING,
              toStatus: ProposedActionStatus.APPROVED,
              actorType: 'WORKER',
              details: {
                rateLimited: true,
                retryAfterSeconds: error.retryAfterSeconds,
                error: errMsg,
              } as Prisma.InputJsonValue,
            },
          });
        });
        return;
      }

      const canRetry = row.attempts < row.maxAttempts;
      if (canRetry) {
        const delayMs = computeActionBackoffMs(row.attempts);
        const nextAttemptAt = new Date(Date.now() + delayMs);
        await this.prisma.$transaction(async (tx) => {
          await tx.proposedAction.update({
            where: { id: row.id },
            data: {
              status: ProposedActionStatus.APPROVED,
              nextAttemptAt,
              lastError: errMsg,
            },
          });
          await tx.actionAuditLog.create({
            data: {
              organizationId: row.organizationId,
              actionId: row.id,
              fromStatus: ProposedActionStatus.EXECUTING,
              toStatus: ProposedActionStatus.APPROVED,
              actorType: 'WORKER',
              details: {
                retrying: true,
                nextAttemptAt: nextAttemptAt.toISOString(),
                error: errMsg,
              } as Prisma.InputJsonValue,
            },
          });
        });
        return;
      }

      await this.prisma.$transaction(async (tx) => {
        await tx.proposedAction.update({
          where: { id: row.id },
          data: {
            status: ProposedActionStatus.FAILED,
            lastError: errMsg,
          },
        });
        await tx.actionAuditLog.create({
          data: {
            organizationId: row.organizationId,
            actionId: row.id,
            fromStatus: ProposedActionStatus.EXECUTING,
            toStatus: ProposedActionStatus.FAILED,
            actorType: 'WORKER',
            details: { error: errMsg, attempts: row.attempts } as Prisma.InputJsonValue,
          },
        });
      });
    }
  }
}
