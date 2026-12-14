import { createHash, randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CrmConnectionStatus,
  CrmProvider,
  MeetingStatus,
  Prisma,
  ProposedActionStatus,
  ProposedActionType,
  UserRole,
} from '@prisma/client';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { QuotaService } from '../billing/quota.service.js';
import type {
  CrmDealSummary,
  CrmFieldMapping,
} from '../crm/adapters/crm-adapter.interface.js';
import { CrmService } from '../crm/crm.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ActionExecutionWorker } from './action-execution.worker.js';
import type {
  ApproveActionsDto,
  SubmitApprovalLinkDto,
  UpdateProposedActionDto,
} from './dto/actions.dto.js';

export interface RequestAuditMeta {
  ip?: string | null;
  userAgent?: string | null;
}

interface DealHealthJson {
  status?: 'HOT' | 'WARM' | 'AT_RISK';
  winProbability?: number;
  positiveSignals?: string[];
  redFlags?: string[];
  mutualActionPlan?: Array<{
    step?: string;
    owner?: 'SELLER' | 'PROSPECT';
    dueDateText?: string;
  }>;
}

interface HandoffAuditJson {
  promises?: Array<{
    category?: string;
    promise?: string;
    timestampSeconds?: number;
    riskLevel?: string;
    verified?: boolean;
    verbatimQuote?: string;
    segmentIds?: string[];
  }>;
  handoffSummary?: string;
}

interface WhatsappKitJson {
  immediateFollowUp?: string;
}

interface FollowUpEmailJson {
  subject?: string;
  body?: string;
}

const CRM_WRITE_TYPES = new Set<ProposedActionType>([
  ProposedActionType.CRM_CREATE_NOTE,
  ProposedActionType.CRM_CREATE_TASK,
  ProposedActionType.NEXT_MEETING_TASK,
  ProposedActionType.CRM_UPDATE_DEAL,
]);

const APPROVAL_LINK_TTL_MS = 24 * 60 * 60 * 1000;

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function asJsonObject<T>(val: Prisma.JsonValue | null | undefined): T | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  return val as unknown as T;
}

function formatDueDateIso(daysFromNow: number): string {
  const d = new Date(Date.now() + daysFromNow * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

@Injectable()
export class ActionsService {
  private readonly logger = new Logger(ActionsService.name);
  private readonly frontendUrl: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly crmService: CrmService,
    private readonly worker: ActionExecutionWorker,
    @Optional() private readonly quotaService?: QuotaService,
    @Optional() config?: ConfigService,
  ) {
    this.frontendUrl = (
      config?.get<string>('FRONTEND_URL') ??
      process.env.FRONTEND_URL ??
      'http://localhost:5173'
    ).replace(/\/+$/, '');
  }

  /**
   * Gera de forma idempotente as propostas pós-call para uma reunião COMPLETED.
   */
  async generateProposalsForMeeting(meetingId: string): Promise<{ created: number }> {
    const meeting = await this.prisma.meeting.findUnique({
      where: { id: meetingId },
      include: {
        complianceScore: true,
        actionItems: { orderBy: { createdAt: 'asc' } },
      },
    });

    if (!meeting || meeting.status !== MeetingStatus.COMPLETED) {
      return { created: 0 };
    }

    const activeConnection = await this.crmService.getActiveConnectionRecord(
      meeting.organizationId,
    );
    const fieldMapping = asJsonObject<CrmFieldMapping>(
      activeConnection?.fieldMapping,
    );

    // Matching seguro de Deal: pré-preenche SOMENTE se houver exatamente 1 negócio aberto compatível
    let matchedDeal: CrmDealSummary | null = null;
    if (
      activeConnection &&
      activeConnection.status === CrmConnectionStatus.CONNECTED
    ) {
      try {
        const searchTerm = meeting.title
          .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
          .trim()
          .slice(0, 60);
        if (searchTerm.length >= 3) {
          const candidates = await this.crmService.searchDeals(
            meeting.organizationId,
            { search: searchTerm, limit: 5 },
          );
          if (candidates.length === 1) {
            matchedDeal = candidates[0];
          }
        }
      } catch {
        // Matching é melhor-esforço; falha não impede geração das propostas
      }
    }

    const dealHealth = asJsonObject<DealHealthJson>(meeting.dealHealth);
    const handoffAudit = asJsonObject<HandoffAuditJson>(meeting.handoffAudit);
    const whatsappKit = asJsonObject<WhatsappKitJson>(meeting.whatsappKit);
    const followUpEmail = asJsonObject<FollowUpEmailJson>(meeting.followUpEmail);

    const verifiedPromises = (handoffAudit?.promises ?? []).filter(
      (p) => p.verified === true && Boolean(p.promise),
    );

    const noteLines: string[] = [
      `Resumo Pós-Call — ${meeting.title}`,
      `Score de Conformidade: ${meeting.complianceScore ? Number(meeting.complianceScore.score) : 'N/A'}/100`,
    ];
    if (dealHealth?.status) {
      noteLines.push(
        `Saúde do Deal: ${dealHealth.status} (${dealHealth.winProbability ?? 0}% prob. estimada)`,
      );
    }
    if (meeting.complianceScore?.notes) {
      noteLines.push('', meeting.complianceScore.notes.trim());
    }
    if (verifiedPromises.length > 0) {
      noteLines.push('', 'Promessas Verificadas na Transcrição:');
      for (const p of verifiedPromises) {
        const quote = p.verbatimQuote ? ` ("${p.verbatimQuote}")` : '';
        noteLines.push(`- [${p.category ?? 'COMPROMISSO'}] ${p.promise}${quote}`);
      }
    }
    if (handoffAudit?.handoffSummary) {
      noteLines.push('', `Handoff: ${handoffAudit.handoffSummary}`);
    }

    const firstVerifiedQuote = verifiedPromises[0]?.verbatimQuote;
    const firstVerifiedSegs = verifiedPromises[0]?.segmentIds?.join(', ');

    const proposals: Array<{
      idempotencyKey: string;
      type: ProposedActionType;
      isReversible: boolean;
      title: string;
      rationale: string;
      payload: Record<string, unknown>;
    }> = [
      {
        idempotencyKey: `meeting:${meeting.id}:crm_note`,
        type: ProposedActionType.CRM_CREATE_NOTE,
        isReversible: true,
        title: `Registrar nota executiva da call "${meeting.title}" no CRM`,
        rationale: firstVerifiedQuote
          ? `Resumo estruturado + ${verifiedPromises.length} promessa(s) verificada(s) [${firstVerifiedSegs ?? 'transcrição'}]: "${firstVerifiedQuote}"`
          : 'Mantém o histórico do negócio atualizado automaticamente com resumo, scorecard e próximos passos.',
        payload: {
          content: noteLines.join('\n'),
        },
      },
    ];

    // Até 3 tarefas a partir do Mutual Action Plan ou actionItems
    const taskCandidates: Array<{ subject: string; note?: string; dueDays: number }> = [];
    for (const step of dealHealth?.mutualActionPlan ?? []) {
      if (step.step && step.owner !== 'PROSPECT') {
        taskCandidates.push({
          subject: step.step.trim().slice(0, 140),
          note: step.dueDateText
            ? `Prazo citado na call: ${step.dueDateText}`
            : `Origem: reunião "${meeting.title}"`,
          dueDays: 2,
        });
      }
    }
    for (const item of meeting.actionItems) {
      if (taskCandidates.length >= 3) break;
      if (item.description && !taskCandidates.some((t) => t.subject === item.description)) {
        taskCandidates.push({
          subject: item.description.trim().slice(0, 140),
          note: `Item de ação extraído da call "${meeting.title}"`,
          dueDays: 2,
        });
      }
    }

    taskCandidates.slice(0, 3).forEach((task, idx) => {
      proposals.push({
        idempotencyKey: `meeting:${meeting.id}:crm_task:${idx}`,
        type: ProposedActionType.CRM_CREATE_TASK,
        isReversible: true,
        title: `Criar tarefa: ${task.subject}`,
        rationale: 'Próximo passo de responsabilidade do vendedor detectado na análise da call.',
        payload: {
          subject: task.subject,
          note: task.note ?? '',
          dueDate: formatDueDateIso(task.dueDays),
          activityType: fieldMapping?.defaultActivityType || 'task',
        },
      });
    });

    // Atualização de etapa do Deal (quando mapeada na conexão CRM)
    if (dealHealth?.status && fieldMapping) {
      const targetStageId =
        dealHealth.status === 'HOT'
          ? fieldMapping.hotStageId
          : dealHealth.status === 'WARM'
            ? fieldMapping.warmStageId
            : fieldMapping.atRiskStageId;

      if (targetStageId) {
        proposals.push({
          idempotencyKey: `meeting:${meeting.id}:crm_update_deal`,
          type: ProposedActionType.CRM_UPDATE_DEAL,
          isReversible: true,
          title: `Atualizar etapa do negócio no funil (${dealHealth.status})`,
          rationale: `Saúde do deal classificada como ${dealHealth.status} (${dealHealth.winProbability ?? 0}%). Reversível via Undo.`,
          payload: {
            stageId: targetStageId,
            dealHealthStatus: dealHealth.status,
          },
        });
      }
    }

    // Rascunho de follow-up (irreversível pois é rascunho/envio)
    const draftSubject =
      followUpEmail?.subject || `Próximos passos — ${meeting.title}`;
    const draftBody =
      followUpEmail?.body ||
      whatsappKit?.immediateFollowUp ||
      meeting.complianceScore?.notes ||
      `Olá! Obrigado pela conversa sobre "${meeting.title}". Seguem os próximos passos combinados.`;

    proposals.push({
      idempotencyKey: `meeting:${meeting.id}:followup_email_draft`,
      type: ProposedActionType.FOLLOWUP_EMAIL_DRAFT,
      isReversible: false,
      title: `Confirmar rascunho de follow-up pós-call`,
      rationale: 'Rascunho pronto ancorado nos compromissos reais desta reunião (ação irreversível após confirmação).',
      payload: {
        subject: draftSubject,
        body: draftBody,
      },
    });

    let created = 0;
    for (const proposal of proposals) {
      const exists = await this.prisma.proposedAction.findUnique({
        where: { idempotencyKey: proposal.idempotencyKey },
        select: { id: true },
      });
      if (exists) continue;

      const createdAction = await this.prisma.proposedAction.create({
        data: {
          organizationId: meeting.organizationId,
          meetingId: meeting.id,
          userId: meeting.userId,
          crmConnectionId: activeConnection?.id ?? null,
          type: proposal.type,
          status: ProposedActionStatus.PROPOSED,
          isReversible: proposal.isReversible,
          title: proposal.title,
          rationale: proposal.rationale,
          targetDealId: matchedDeal?.id ?? null,
          targetDealTitle: matchedDeal?.title ?? null,
          payload: proposal.payload as Prisma.InputJsonValue,
          idempotencyKey: proposal.idempotencyKey,
        },
      });

      await this.prisma.actionAuditLog.create({
        data: {
          organizationId: meeting.organizationId,
          actionId: createdAction.id,
          fromStatus: null,
          toStatus: ProposedActionStatus.PROPOSED,
          actorType: 'SYSTEM',
          details: {
            meetingId: meeting.id,
            matchedDealId: matchedDeal?.id ?? null,
          } as Prisma.InputJsonValue,
        },
      });
      created += 1;
    }

    return { created };
  }

  async generateForMeetingAsActor(
    actor: AuthenticatedUser,
    meetingId: string,
  ): Promise<{ created: number }> {
    const meeting = await this.prisma.meeting.findFirst({
      where: {
        id: meetingId,
        organizationId: actor.organizationId,
        ...(actor.role === UserRole.SELLER ? { userId: actor.id } : {}),
      },
      select: { id: true, status: true },
    });

    if (!meeting) {
      throw new NotFoundException('Reunião não encontrada.');
    }
    if (meeting.status !== MeetingStatus.COMPLETED) {
      throw new BadRequestException(
        'A fila de ações só pode ser gerada para reuniões já concluídas.',
      );
    }

    return this.generateProposalsForMeeting(meeting.id);
  }

  async listActions(
    actor: AuthenticatedUser,
    filters: {
      meetingId?: string;
      status?: ProposedActionStatus;
      limit?: number;
    },
  ) {
    const limit = Math.min(100, Math.max(1, filters.limit ?? 50));
    const baseWhere: Prisma.ProposedActionWhereInput = {
      organizationId: actor.organizationId,
      ...(actor.role === UserRole.SELLER ? { userId: actor.id } : {}),
      ...(filters.meetingId ? { meetingId: filters.meetingId } : {}),
    };

    const [items, grouped] = await Promise.all([
      this.prisma.proposedAction.findMany({
        where: {
          ...baseWhere,
          ...(filters.status ? { status: filters.status } : {}),
        },
        include: {
          meeting: { select: { id: true, title: true } },
          crmConnection: { select: { id: true, provider: true, dryRun: true } },
        },
        orderBy: [{ createdAt: 'desc' }],
        take: limit,
      }),
      this.prisma.proposedAction.groupBy({
        by: ['status'],
        where: baseWhere,
        _count: { _all: true },
      }),
    ]);

    const countByStatus = new Map<ProposedActionStatus, number>();
    for (const g of grouped) {
      countByStatus.set(g.status, g._count._all);
    }

    return {
      items,
      summary: {
        proposedCount: countByStatus.get(ProposedActionStatus.PROPOSED) ?? 0,
        approvedCount:
          (countByStatus.get(ProposedActionStatus.APPROVED) ?? 0) +
          (countByStatus.get(ProposedActionStatus.EXECUTING) ?? 0),
        executedCount: countByStatus.get(ProposedActionStatus.EXECUTED) ?? 0,
        failedCount: countByStatus.get(ProposedActionStatus.FAILED) ?? 0,
        undoneCount: countByStatus.get(ProposedActionStatus.UNDONE) ?? 0,
      },
    };
  }

  private async findAccessibleAction(actor: AuthenticatedUser, actionId: string) {
    const action = await this.prisma.proposedAction.findFirst({
      where: {
        id: actionId,
        organizationId: actor.organizationId,
      },
    });
    if (!action) {
      throw new NotFoundException('Ação não encontrada.');
    }
    if (actor.role === UserRole.SELLER && action.userId !== actor.id) {
      throw new ForbiddenException(
        'Você não tem permissão para acessar esta ação.',
      );
    }
    return action;
  }

  async updateAction(
    actor: AuthenticatedUser,
    actionId: string,
    dto: UpdateProposedActionDto,
  ) {
    const action = await this.findAccessibleAction(actor, actionId);
    if (
      action.status !== ProposedActionStatus.PROPOSED &&
      action.status !== ProposedActionStatus.FAILED
    ) {
      throw new BadRequestException(
        'Somente ações pendentes (PROPOSED) ou com falha (FAILED) podem ser editadas.',
      );
    }

    return this.prisma.proposedAction.update({
      where: { id: action.id },
      data: {
        ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
        ...(dto.targetDealId !== undefined
          ? { targetDealId: dto.targetDealId }
          : {}),
        ...(dto.targetDealTitle !== undefined
          ? { targetDealTitle: dto.targetDealTitle }
          : {}),
        ...(dto.payload !== undefined
          ? { payload: dto.payload as Prisma.InputJsonValue }
          : {}),
      },
    });
  }

  async approveActions(
    actor: AuthenticatedUser,
    dto: ApproveActionsDto,
    meta: RequestAuditMeta = {},
  ) {
    return this.executeApprovalBatch({
      organizationId: actor.organizationId,
      actorUserId: actor.id,
      actorRole: actor.role,
      actionIds: dto.actionIds,
      targetDealId: dto.targetDealId,
      targetDealTitle: dto.targetDealTitle,
      viaToken: false,
      meta,
    });
  }

  private async executeApprovalBatch(params: {
    organizationId: string;
    actorUserId: string;
    actorRole?: UserRole;
    actionIds: string[];
    targetDealId?: string;
    targetDealTitle?: string;
    viaToken: boolean;
    meetingIdConstraint?: string;
    meta: RequestAuditMeta;
  }) {
    const actions = await this.prisma.proposedAction.findMany({
      where: {
        id: { in: params.actionIds },
        organizationId: params.organizationId,
        ...(params.meetingIdConstraint
          ? { meetingId: params.meetingIdConstraint }
          : {}),
      },
    });

    if (actions.length === 0) {
      throw new NotFoundException('Nenhuma ação válida encontrada para aprovação.');
    }

    for (const action of actions) {
      if (
        params.actorRole === UserRole.SELLER &&
        action.userId !== params.actorUserId
      ) {
        throw new ForbiddenException(
          'Você só pode aprovar ações das suas próprias reuniões.',
        );
      }
      if (
        action.status !== ProposedActionStatus.PROPOSED &&
        action.status !== ProposedActionStatus.FAILED
      ) {
        throw new BadRequestException(
          `A ação "${action.title}" não está disponível para aprovação (status atual: ${action.status}).`,
        );
      }
    }

    const hasCrmActions = actions.some((a) => CRM_WRITE_TYPES.has(a.type));
    let activeConnection: Awaited<
      ReturnType<CrmService['getActiveConnectionRecord']>
    > = null;

    if (hasCrmActions) {
      activeConnection = await this.crmService.getActiveConnectionRecord(
        params.organizationId,
      );
      if (
        !activeConnection ||
        activeConnection.status !== CrmConnectionStatus.CONNECTED
      ) {
        throw new BadRequestException(
          'Conecte um CRM (Pipedrive ou CRM Demo) em Integrações antes de aprovar ações de CRM.',
        );
      }

      // Feature gating: CRM real (Pipedrive / RD Station) exige plano GROWTH+
      if (activeConnection.provider !== CrmProvider.MOCK) {
        await this.quotaService?.assertCanUseCrmSync(params.organizationId);
      }

      for (const action of actions) {
        if (CRM_WRITE_TYPES.has(action.type)) {
          const resolvedDealId = params.targetDealId || action.targetDealId;
          if (!resolvedDealId) {
            throw new BadRequestException(
              `Selecione um Negócio (Deal) no CRM antes de aprovar "${action.title}".`,
            );
          }
        }
      }
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const results = [];
      for (const action of actions) {
        const isCrm = CRM_WRITE_TYPES.has(action.type);
        const nextDealId = params.targetDealId ?? action.targetDealId;
        const nextDealTitle = params.targetDealTitle ?? action.targetDealTitle;

        const row = await tx.proposedAction.update({
          where: { id: action.id },
          data: {
            status: ProposedActionStatus.APPROVED,
            crmConnectionId: isCrm
              ? (activeConnection?.id ?? action.crmConnectionId)
              : action.crmConnectionId,
            targetDealId: isCrm ? nextDealId : action.targetDealId,
            targetDealTitle: isCrm ? nextDealTitle : action.targetDealTitle,
            approvedByUserId: params.actorUserId,
            approvedViaToken: params.viaToken,
            approvedAt: now,
            nextAttemptAt: now,
            lastError: null,
          },
        });

        await tx.actionAuditLog.create({
          data: {
            organizationId: params.organizationId,
            actionId: action.id,
            fromStatus: action.status,
            toStatus: ProposedActionStatus.APPROVED,
            actorType: params.viaToken ? 'APPROVAL_LINK' : 'USER',
            actorId: params.actorUserId,
            actorIp: params.meta.ip ?? null,
            actorUserAgent: params.meta.userAgent ?? null,
            details: {
              targetDealId: nextDealId ?? null,
              viaToken: params.viaToken,
            } as Prisma.InputJsonValue,
          },
        });

        results.push(row);
      }
      return results;
    });

    this.worker.triggerSoon();

    return {
      approvedCount: updated.length,
      items: updated,
    };
  }

  async rejectAction(
    actor: AuthenticatedUser,
    actionId: string,
    reason?: string,
    meta: RequestAuditMeta = {},
  ) {
    const action = await this.findAccessibleAction(actor, actionId);
    if (
      action.status !== ProposedActionStatus.PROPOSED &&
      action.status !== ProposedActionStatus.FAILED
    ) {
      throw new BadRequestException(
        'Somente ações pendentes ou com falha podem ser rejeitadas.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.proposedAction.update({
        where: { id: action.id },
        data: {
          status: ProposedActionStatus.REJECTED,
          lastError: reason?.trim() || null,
        },
      });
      await tx.actionAuditLog.create({
        data: {
          organizationId: actor.organizationId,
          actionId: action.id,
          fromStatus: action.status,
          toStatus: ProposedActionStatus.REJECTED,
          actorType: 'USER',
          actorId: actor.id,
          actorIp: meta.ip ?? null,
          actorUserAgent: meta.userAgent ?? null,
          details: reason ? ({ reason } as Prisma.InputJsonValue) : undefined,
        },
      });
      return updated;
    });
  }

  async retryAction(
    actor: AuthenticatedUser,
    actionId: string,
    meta: RequestAuditMeta = {},
  ) {
    const action = await this.findAccessibleAction(actor, actionId);
    if (action.status !== ProposedActionStatus.FAILED) {
      throw new BadRequestException(
        'Somente ações com falha (FAILED) podem ser reexecutadas.',
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.proposedAction.update({
        where: { id: action.id },
        data: {
          status: ProposedActionStatus.APPROVED,
          attempts: 0,
          nextAttemptAt: new Date(),
          lastError: null,
        },
      });
      await tx.actionAuditLog.create({
        data: {
          organizationId: actor.organizationId,
          actionId: action.id,
          fromStatus: ProposedActionStatus.FAILED,
          toStatus: ProposedActionStatus.APPROVED,
          actorType: 'USER',
          actorId: actor.id,
          actorIp: meta.ip ?? null,
          actorUserAgent: meta.userAgent ?? null,
          details: { manualRetry: true } as Prisma.InputJsonValue,
        },
      });
      return row;
    });

    this.worker.triggerSoon();
    return updated;
  }

  async undoAction(
    actor: AuthenticatedUser,
    actionId: string,
    meta: RequestAuditMeta = {},
  ) {
    const action = await this.findAccessibleAction(actor, actionId);
    if (action.status !== ProposedActionStatus.EXECUTED) {
      throw new BadRequestException(
        'Somente ações já executadas (EXECUTED) podem ser desfeitas.',
      );
    }
    if (!action.isReversible) {
      throw new BadRequestException(
        'Esta ação é irreversível e não pode ser desfeita.',
      );
    }
    if (!action.externalResourceId) {
      throw new BadRequestException(
        'Recurso externo não encontrado para executar o rollback.',
      );
    }

    if (!action.executedInDryRun) {
      const connection = action.crmConnectionId
        ? await this.prisma.crmConnection.findFirst({
            where: {
              id: action.crmConnectionId,
              organizationId: actor.organizationId,
              status: CrmConnectionStatus.CONNECTED,
            },
          })
        : await this.crmService.getActiveConnectionRecord(actor.organizationId);

      if (!connection || connection.status !== CrmConnectionStatus.CONNECTED) {
        throw new BadRequestException(
          'A conexão CRM precisa estar ativa para desfazer esta ação.',
        );
      }

      const ctx = await this.crmService.buildExecutionContext(connection.id);
      const adapter = this.crmService.getAdapter(connection.provider);
      await adapter.rollbackAction(ctx, {
        actionType: action.type,
        externalResourceId: action.externalResourceId,
        targetDealId: action.targetDealId,
        previousState: asJsonObject<Record<string, unknown>>(
          action.previousState,
        ),
      });
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.proposedAction.update({
        where: { id: action.id },
        data: {
          status: ProposedActionStatus.UNDONE,
          undoneAt: new Date(),
        },
      });
      await tx.actionAuditLog.create({
        data: {
          organizationId: actor.organizationId,
          actionId: action.id,
          fromStatus: ProposedActionStatus.EXECUTED,
          toStatus: ProposedActionStatus.UNDONE,
          actorType: 'USER',
          actorId: actor.id,
          actorIp: meta.ip ?? null,
          actorUserAgent: meta.userAgent ?? null,
          details: {
            externalResourceId: action.externalResourceId,
            simulatedDryRunUndo: action.executedInDryRun,
          } as Prisma.InputJsonValue,
        },
      });
      return updated;
    });
  }

  async getActionAudit(actor: AuthenticatedUser, actionId: string) {
    await this.findAccessibleAction(actor, actionId);
    return this.prisma.actionAuditLog.findMany({
      where: {
        actionId,
        organizationId: actor.organizationId,
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  async createApprovalLink(actor: AuthenticatedUser, meetingId: string) {
    const meeting = await this.prisma.meeting.findFirst({
      where: {
        id: meetingId,
        organizationId: actor.organizationId,
        ...(actor.role === UserRole.SELLER ? { userId: actor.id } : {}),
      },
      select: { id: true, title: true },
    });

    if (!meeting) {
      throw new NotFoundException('Reunião não encontrada.');
    }

    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(rawToken);
    const expiresAt = new Date(Date.now() + APPROVAL_LINK_TTL_MS);

    await this.prisma.actionApprovalToken.create({
      data: {
        organizationId: actor.organizationId,
        meetingId: meeting.id,
        createdByUserId: actor.id,
        tokenHash,
        expiresAt,
      },
    });

    return {
      token: rawToken,
      approvalUrl: `${this.frontendUrl}/approve/${rawToken}`,
      expiresAt: expiresAt.toISOString(),
    };
  }

  private async resolveValidToken(rawToken: string) {
    const cleaned = rawToken.trim();
    if (cleaned.length < 16) {
      throw new NotFoundException('Link de aprovação inválido ou expirado.');
    }
    const tokenHash = sha256Hex(cleaned);
    const record = await this.prisma.actionApprovalToken.findUnique({
      where: { tokenHash },
      include: {
        meeting: {
          select: {
            id: true,
            title: true,
            scheduledAt: true,
            dealHealth: true,
            complianceScore: { select: { score: true, notes: true } },
          },
        },
      },
    });

    if (!record || record.revokedAt || record.expiresAt.getTime() <= Date.now()) {
      throw new NotFoundException('Link de aprovação inválido ou expirado.');
    }

    return record;
  }

  async getApprovalLinkContext(rawToken: string) {
    const tokenRecord = await this.resolveValidToken(rawToken);
    const [actions, crmStatus] = await Promise.all([
      this.prisma.proposedAction.findMany({
        where: {
          organizationId: tokenRecord.organizationId,
          meetingId: tokenRecord.meetingId,
        },
        orderBy: { createdAt: 'asc' },
      }),
      this.crmService.getConnectionStatus(tokenRecord.organizationId),
    ]);

    return {
      expiresAt: tokenRecord.expiresAt.toISOString(),
      usedAt: tokenRecord.usedAt?.toISOString() ?? null,
      meeting: {
        id: tokenRecord.meeting.id,
        title: tokenRecord.meeting.title,
        scheduledAt: tokenRecord.meeting.scheduledAt.toISOString(),
        complianceScore: tokenRecord.meeting.complianceScore
          ? Number(tokenRecord.meeting.complianceScore.score)
          : null,
        summary: tokenRecord.meeting.complianceScore?.notes ?? null,
        dealHealth: tokenRecord.meeting.dealHealth ?? null,
      },
      crmConnected: crmStatus.connected,
      crmProvider: crmStatus.connection?.provider ?? null,
      crmDryRun: crmStatus.connection?.dryRun ?? false,
      actions,
    };
  }

  async searchDealsByApprovalToken(rawToken: string, query?: string) {
    const tokenRecord = await this.resolveValidToken(rawToken);
    return this.crmService.searchDeals(tokenRecord.organizationId, {
      search: query,
      limit: 10,
    });
  }

  async submitApprovalLink(
    rawToken: string,
    dto: SubmitApprovalLinkDto,
    meta: RequestAuditMeta = {},
  ) {
    const tokenRecord = await this.resolveValidToken(rawToken);
    const approveIds = dto.approveActionIds ?? [];
    const rejectIds = dto.rejectActionIds ?? [];

    if (approveIds.length === 0 && rejectIds.length === 0) {
      throw new BadRequestException(
        'Selecione pelo menos uma ação para aprovar ou rejeitar.',
      );
    }

    let approvedCount = 0;
    if (approveIds.length > 0) {
      const res = await this.executeApprovalBatch({
        organizationId: tokenRecord.organizationId,
        actorUserId: tokenRecord.createdByUserId,
        actionIds: approveIds,
        targetDealId: dto.targetDealId,
        targetDealTitle: dto.targetDealTitle,
        viaToken: true,
        meetingIdConstraint: tokenRecord.meetingId,
        meta,
      });
      approvedCount = res.approvedCount;
    }

    let rejectedCount = 0;
    if (rejectIds.length > 0) {
      const toReject = await this.prisma.proposedAction.findMany({
        where: {
          id: { in: rejectIds },
          organizationId: tokenRecord.organizationId,
          meetingId: tokenRecord.meetingId,
          status: { in: [ProposedActionStatus.PROPOSED, ProposedActionStatus.FAILED] },
        },
      });
      await this.prisma.$transaction(async (tx) => {
        for (const action of toReject) {
          await tx.proposedAction.update({
            where: { id: action.id },
            data: { status: ProposedActionStatus.REJECTED },
          });
          await tx.actionAuditLog.create({
            data: {
              organizationId: tokenRecord.organizationId,
              actionId: action.id,
              fromStatus: action.status,
              toStatus: ProposedActionStatus.REJECTED,
              actorType: 'APPROVAL_LINK',
              actorId: tokenRecord.createdByUserId,
              actorIp: meta.ip ?? null,
              actorUserAgent: meta.userAgent ?? null,
            },
          });
        }
      });
      rejectedCount = toReject.length;
    }

    const remainingPending = await this.prisma.proposedAction.count({
      where: {
        organizationId: tokenRecord.organizationId,
        meetingId: tokenRecord.meetingId,
        status: ProposedActionStatus.PROPOSED,
      },
    });

    if (remainingPending === 0 && !tokenRecord.usedAt) {
      await this.prisma.actionApprovalToken.update({
        where: { id: tokenRecord.id },
        data: { usedAt: new Date() },
      });
    }

    return {
      approvedCount,
      rejectedCount,
      remainingPending,
    };
  }
}
