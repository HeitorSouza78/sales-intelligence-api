import {
  BedrockRuntimeClient,
  ConverseCommand,
} from '@aws-sdk/client-bedrock-runtime';
import {
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  MeetingStatus,
  Prisma,
  ProposedActionStatus,
  UserRole,
} from '@prisma/client';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { GenerateBriefingDto } from './dto/briefings.dto.js';
import { SemanticMemoryService } from './semantic-memory.service.js';

export interface PreCallBriefingSummary {
  headline: string;
  accountContext: string;
  verifiedPromises: Array<{
    text: string;
    verbatimQuote?: string;
    meetingId: string;
    meetingDate: string;
    timestampSeconds?: number;
  }>;
  openObjections: Array<{
    text: string;
    severity?: string;
    meetingId: string;
  }>;
  pendingActions: Array<{
    id: string;
    title: string;
    status: string;
  }>;
  semanticHighlights: Array<{
    content: string;
    meetingId: string;
    startSeconds: number;
  }>;
  suggestedQuestions: string[];
  watchOuts: string[];
}

interface HandoffPromiseRaw {
  promise?: string;
  verified?: boolean;
  verbatimQuote?: string;
  timestampSeconds?: number;
  riskLevel?: string;
}

interface ObjectionRaw {
  objection?: string;
  severity?: string;
}

const DEFAULT_BEDROCK_MODEL = 'amazon.nova-lite-v1:0';

function asObj<T>(val: Prisma.JsonValue | null | undefined): T | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  return val as unknown as T;
}

function asArr<T>(val: Prisma.JsonValue | null | undefined): T[] {
  return Array.isArray(val) ? (val as unknown as T[]) : [];
}

@Injectable()
export class BriefingsService {
  private readonly logger = new Logger(BriefingsService.name);
  private readonly bedrock: BedrockRuntimeClient;
  private readonly modelId: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly semanticMemory: SemanticMemoryService,
    @Optional() config?: ConfigService,
    @Optional() bedrockClient?: BedrockRuntimeClient,
  ) {
    const awsRegion =
      config?.get<string>('AWS_REGION') ?? process.env.AWS_REGION ?? 'us-east-2';
    const bedrockRegion =
      config?.get<string>('BEDROCK_REGION') ??
      process.env.BEDROCK_REGION ??
      awsRegion;
    this.modelId =
      config?.get<string>('BEDROCK_MODEL_BASIC') ??
      process.env.BEDROCK_MODEL_BASIC ??
      DEFAULT_BEDROCK_MODEL;

    const accessKeyId =
      config?.get<string>('AWS_ACCESS_KEY_ID') ?? process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey =
      config?.get<string>('AWS_SECRET_ACCESS_KEY') ??
      process.env.AWS_SECRET_ACCESS_KEY;

    this.bedrock =
      bedrockClient ??
      new BedrockRuntimeClient({
        region: bedrockRegion,
        ...(accessKeyId && secretAccessKey
          ? { credentials: { accessKeyId, secretAccessKey } }
          : {}),
      });
  }

  async listBriefings(
    actor: AuthenticatedUser,
    prospectAccountId?: string,
  ) {
    return this.prisma.preCallBriefing.findMany({
      where: {
        organizationId: actor.organizationId,
        ...(actor.role === UserRole.SELLER ? { userId: actor.id } : {}),
        ...(prospectAccountId ? { prospectAccountId } : {}),
      },
      include: {
        prospectAccount: {
          select: { id: true, name: true, domain: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
  }

  async getBriefingById(actor: AuthenticatedUser, id: string) {
    const briefing = await this.prisma.preCallBriefing.findFirst({
      where: {
        id,
        organizationId: actor.organizationId,
        ...(actor.role === UserRole.SELLER ? { userId: actor.id } : {}),
      },
      include: {
        prospectAccount: {
          select: { id: true, name: true, domain: true, crmDealTitle: true },
        },
      },
    });
    if (!briefing) {
      throw new NotFoundException('Briefing Pré-Call não encontrado.');
    }
    return briefing;
  }

  async generateBriefing(
    actor: AuthenticatedUser,
    dto: GenerateBriefingDto,
  ) {
    // Idempotência por (organizationId, calendarEventId)
    if (dto.calendarEventId) {
      const existing = await this.prisma.preCallBriefing.findUnique({
        where: {
          organizationId_calendarEventId: {
            organizationId: actor.organizationId,
            calendarEventId: dto.calendarEventId,
          },
        },
      });
      if (existing) {
        return existing;
      }
    }

    const account = await this.prisma.prospectAccount.findFirst({
      where: {
        id: dto.prospectAccountId,
        organizationId: actor.organizationId,
      },
    });
    if (!account) {
      throw new NotFoundException('Conta não encontrada nesta organização.');
    }

    // 80% SQL determinístico: últimas 3 reuniões COMPLETED da conta
    const recentMeetings = await this.prisma.meeting.findMany({
      where: {
        organizationId: actor.organizationId,
        prospectAccountId: account.id,
        status: MeetingStatus.COMPLETED,
        ...(actor.role === UserRole.SELLER ? { userId: actor.id } : {}),
      },
      include: {
        complianceScore: { select: { score: true, notes: true } },
        proposedActions: {
          where: {
            status: {
              in: [ProposedActionStatus.PROPOSED, ProposedActionStatus.FAILED],
            },
          },
          select: { id: true, title: true, status: true },
        },
      },
      orderBy: { scheduledAt: 'desc' },
      take: 3,
    });

    const verifiedPromises: PreCallBriefingSummary['verifiedPromises'] = [];
    const openObjections: PreCallBriefingSummary['openObjections'] = [];
    const pendingActions: PreCallBriefingSummary['pendingActions'] = [];

    for (const m of recentMeetings) {
      const ha = asObj<{ promises?: HandoffPromiseRaw[] }>(m.handoffAudit);
      for (const p of ha?.promises ?? []) {
        if (p.verified === true && p.promise) {
          verifiedPromises.push({
            text: p.promise,
            verbatimQuote: p.verbatimQuote,
            meetingId: m.id,
            meetingDate: m.scheduledAt.toISOString(),
            timestampSeconds: p.timestampSeconds,
          });
        }
      }
      for (const obj of asArr<ObjectionRaw>(m.objections)) {
        if (obj.objection) {
          openObjections.push({
            text: obj.objection,
            severity: obj.severity,
            meetingId: m.id,
          });
        }
      }
      for (const act of m.proposedActions) {
        pendingActions.push({
          id: act.id,
          title: act.title,
          status: act.status,
        });
      }
    }

    // 20% Memória Semântica (pgvector estritamente filtrado por orgId + prospectAccountId)
    const queryText =
      dto.focusTopic?.trim() ||
      [
        account.name,
        ...openObjections.slice(0, 2).map((o) => o.text),
        ...verifiedPromises.slice(0, 2).map((p) => p.text),
      ]
        .filter(Boolean)
        .join(' — ') ||
      'próximos passos, promessas, prazos e restrições';

    const semanticRows = await this.semanticMemory.searchAccountMemory({
      organizationId: actor.organizationId,
      prospectAccountId: account.id,
      queryText,
      limit: 4,
    });

    const semanticHighlights = semanticRows.map((row) => ({
      content: row.content.slice(0, 320),
      meetingId: row.meetingId,
      startSeconds: row.startSeconds,
    }));

    const accountContext =
      recentMeetings.length > 0
        ? `${recentMeetings.length} reunião(ões) analisada(s) com ${account.name}${account.domain ? ` (${account.domain})` : ''}. ${verifiedPromises.length} promessa(s) verificada(s) e ${openObjections.length} objeção(ões) mapeada(s).`
        : `Conta ${account.name}${account.domain ? ` (${account.domain})` : ''} sem reuniões concluídas anteriores.`;

    const synthesized = await this.synthesizeWithBedrockOrFallback({
      accountName: account.name,
      focusTopic: dto.focusTopic,
      accountContext,
      verifiedPromises,
      openObjections,
      pendingActions,
      semanticHighlights,
    });

    const summary: PreCallBriefingSummary = {
      headline: synthesized.headline,
      accountContext,
      verifiedPromises,
      openObjections,
      pendingActions,
      semanticHighlights,
      suggestedQuestions: synthesized.suggestedQuestions,
      watchOuts: synthesized.watchOuts,
    };

    return this.prisma.preCallBriefing.create({
      data: {
        organizationId: actor.organizationId,
        prospectAccountId: account.id,
        userId: actor.id,
        calendarEventId: dto.calendarEventId ?? null,
        scheduledFor: dto.scheduledFor ? new Date(dto.scheduledFor) : null,
        summary: summary as unknown as Prisma.InputJsonValue,
      },
      include: {
        prospectAccount: {
          select: { id: true, name: true, domain: true },
        },
      },
    });
  }

  private async synthesizeWithBedrockOrFallback(input: {
    accountName: string;
    focusTopic?: string;
    accountContext: string;
    verifiedPromises: PreCallBriefingSummary['verifiedPromises'];
    openObjections: PreCallBriefingSummary['openObjections'];
    pendingActions: PreCallBriefingSummary['pendingActions'];
    semanticHighlights: PreCallBriefingSummary['semanticHighlights'];
  }): Promise<{
    headline: string;
    suggestedQuestions: string[];
    watchOuts: string[];
  }> {
    const fallbackHeadline = `Briefing Pré-Call — ${input.accountName}${input.focusTopic ? ` (${input.focusTopic})` : ''}`;
    const fallbackQuestions: string[] = [];
    if (input.openObjections[0]) {
      fallbackQuestions.push(
        `Como evoluiu internamente a questão de "${input.openObjections[0].text}" desde a última conversa?`,
      );
    }
    if (input.verifiedPromises[0]) {
      fallbackQuestions.push(
        `Validando nosso combinado anterior ("${input.verifiedPromises[0].text}"): o escopo e o cronograma continuam alinhados?`,
      );
    }
    fallbackQuestions.push(
      'Quem mais precisa aprovar a decisão para avançarmos para o próximo marco datado ainda esta semana?',
    );
    fallbackQuestions.push(
      'Qual critério objetivo define sucesso nos primeiros 30 dias após o início?',
    );

    const fallbackWatchOuts: string[] = [];
    for (const p of input.verifiedPromises.slice(0, 2)) {
      fallbackWatchOuts.push(
        `Compromisso já assumido em call anterior: "${p.text}" — evite contradizer prazo ou escopo.`,
      );
    }
    if (input.pendingActions.length > 0) {
      fallbackWatchOuts.push(
        `Há ${input.pendingActions.length} ação(ões) pós-call ainda pendente(s) de aprovação no CRM.`,
      );
    }
    if (fallbackWatchOuts.length === 0) {
      fallbackWatchOuts.push(
        'Feche a call com próximo passo datado e responsável definido para manter o SLA < 1h.',
      );
    }

    if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
      return {
        headline: fallbackHeadline,
        suggestedQuestions: fallbackQuestions.slice(0, 4),
        watchOuts: fallbackWatchOuts.slice(0, 4),
      };
    }

    try {
      const prompt = [
        'Você é um estrategista comercial B2B preparando um Briefing Pré-Call ultra-objetivo em português do Brasil.',
        `Conta: ${input.accountName}`,
        `Contexto: ${input.accountContext}`,
        input.focusTopic ? `Pauta da call: ${input.focusTopic}` : '',
        `Promessas verificadas: ${JSON.stringify(input.verifiedPromises.map((p) => p.text))}`,
        `Objeções em aberto: ${JSON.stringify(input.openObjections.map((o) => o.text))}`,
        `Trechos da memória: ${JSON.stringify(input.semanticHighlights.map((s) => s.content))}`,
        'Responda APENAS com JSON válido: {"headline": "...", "suggestedQuestions": ["...", "...", "..."], "watchOuts": ["...", "..."]}',
      ]
        .filter(Boolean)
        .join('\n');

      const res = await this.bedrock.send(
        new ConverseCommand({
          modelId: this.modelId,
          messages: [{ role: 'user', content: [{ text: prompt }] }],
          inferenceConfig: { maxTokens: 600, temperature: 0.3 },
        }),
      );

      const text = (res.output?.message?.content ?? [])
        .map((b) => ('text' in b && typeof b.text === 'string' ? b.text : ''))
        .join('')
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

      const start = text.indexOf('{');
      const end = text.lastIndexOf('}');
      const parsed = JSON.parse(
        start >= 0 && end > start ? text.slice(start, end + 1) : text,
      ) as {
        headline?: string;
        suggestedQuestions?: string[];
        watchOuts?: string[];
      };

      return {
        headline:
          typeof parsed.headline === 'string' && parsed.headline.trim()
            ? parsed.headline.trim()
            : fallbackHeadline,
        suggestedQuestions:
          Array.isArray(parsed.suggestedQuestions) &&
          parsed.suggestedQuestions.length > 0
            ? parsed.suggestedQuestions.slice(0, 4).map(String)
            : fallbackQuestions.slice(0, 4),
        watchOuts:
          Array.isArray(parsed.watchOuts) && parsed.watchOuts.length > 0
            ? parsed.watchOuts.slice(0, 4).map(String)
            : fallbackWatchOuts.slice(0, 4),
      };
    } catch (error) {
      this.logger.warn(
        `[BriefingsService] Fallback determinístico ativado na síntese do briefing: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return {
        headline: fallbackHeadline,
        suggestedQuestions: fallbackQuestions.slice(0, 4),
        watchOuts: fallbackWatchOuts.slice(0, 4),
      };
    }
  }
}
