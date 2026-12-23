import {
  BedrockRuntimeClient,
  ConverseCommand,
} from '@aws-sdk/client-bedrock-runtime';
import {
  BadRequestException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CaseAnalysisStatus,
  CaseAuditAction,
  CaseDocumentStatus,
  CaseDocumentType,
  LegalArea,
  MeetingStatus,
  Plan,
  Prisma,
  UsageEventType,
} from '@prisma/client';
import type { Request } from 'express';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { normalizePlanCode } from '../billing/plan-catalog.js';
import { PlanLimitException } from '../billing/plan-limit.exception.js';
import { QuotaService } from '../billing/quota.service.js';
import { UsageLedgerService } from '../billing/usage-ledger.service.js';
import { MeetingsGateway } from '../meetings/meetings.gateway.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CaseAccessService } from './case-access.service.js';
import {
  normalizeLegalText,
  scanProceduralIncidents,
  verifyAndNormalizeCrossAnalysis,
  type VerifiedCaseAnalysisResult,
} from './case-analysis.verifier.js';
import { CaseDocumentsService } from './case-documents.service.js';
import type {
  ReviewCaseFindingDto,
  RunCaseAnalysisDto,
} from './dto/case-analysis.dto.js';
import {
  getThesesCatalog,
  type LegalThesisTemplate,
  resolveSelectedTheses,
} from './legal-theses.constants.js';
import {
  formatSpeakerChunkPrefix,
  parseSpeakerLabels,
} from './speaker-roles.constants.js';
import { normalizeTranscriptSegments } from './speaker-samples.util.js';

export interface FindingReviewEntry {
  verified: boolean;
  reviewedByUserId: string;
  reviewedByName: string;
  reviewedAt: string;
  note?: string;
}

export type FindingReviewsMap = Record<string, FindingReviewEntry>;

const DEFAULT_BEDROCK_MODEL_BASIC = 'amazon.nova-lite-v1:0';
const DIRECT_TRANSCRIPT_CHAR_LIMIT = 28_000;
const MAX_MAP_BLOCK_CHARS = 22_000;
const MAP_BLOCK_OVERLAP_SEGMENTS = 2;
const MAP_CONCURRENCY = 2;
const MAX_RAG_CHUNKS = 30;
const ORPHAN_RUNNING_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutos

interface MeetingForAnalysis {
  id: string;
  title: string;
  hearingLabel: string | null;
  transcriptSegments: unknown;
  speakerLabels: unknown;
}

interface DocumentForAnalysis {
  id: string;
  docType: string;
  title: string;
  pageCount: number | null;
  extractedText: string | null;
  structuredClaims: unknown;
}

interface FormattedTranscriptBlock {
  blockIndex: number;
  meetingAlias: string;
  meetingId: string;
  hearingLabel: string;
  text: string;
}

interface RagContextResult {
  text: string;
  chunksUsed: number;
  mode: 'PGVECTOR' | 'LEXICAL_FALLBACK';
}

const DOC_TYPE_PRIORITY: Record<string, number> = {
  [CaseDocumentType.DECISAO_SANEAMENTO]: 4,
  [CaseDocumentType.CONTESTACAO]: 3,
  [CaseDocumentType.PETICAO_INICIAL]: 3,
  [CaseDocumentType.REPLICA]: 2,
  [CaseDocumentType.ATA_AUDIENCIA]: 1,
  [CaseDocumentType.OUTRO]: 1,
};

@Injectable()
export class CaseAnalysisService {
  private readonly logger = new Logger(CaseAnalysisService.name);
  private readonly bedrock: BedrockRuntimeClient;
  private readonly modelBasicId: string;
  private readonly modelEnterpriseId: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly caseAccess: CaseAccessService,
    private readonly caseDocuments: CaseDocumentsService,
    config: ConfigService,
    @Optional() private readonly quotaService?: QuotaService,
    @Optional() private readonly usageLedger?: UsageLedgerService,
    @Optional() bedrockClient?: BedrockRuntimeClient,
    @Optional()
    @Inject(forwardRef(() => MeetingsGateway))
    private readonly meetingsGateway?: MeetingsGateway,
  ) {
    const region =
      config.get<string>('BEDROCK_REGION') ||
      config.get<string>('AWS_REGION') ||
      process.env.BEDROCK_REGION ||
      process.env.AWS_REGION ||
      'us-east-2';
    const accessKeyId = config.get<string>('AWS_ACCESS_KEY_ID');
    const secretAccessKey = config.get<string>('AWS_SECRET_ACCESS_KEY');

    this.bedrock =
      bedrockClient ??
      new BedrockRuntimeClient({
        region,
        ...(accessKeyId && secretAccessKey
          ? { credentials: { accessKeyId, secretAccessKey } }
          : {}),
      });
    this.modelBasicId =
      config.get<string>('BEDROCK_MODEL_BASIC') ||
      process.env.BEDROCK_MODEL_BASIC ||
      DEFAULT_BEDROCK_MODEL_BASIC;
    this.modelEnterpriseId =
      config.get<string>('BEDROCK_MODEL_ENTERPRISE') ||
      process.env.BEDROCK_MODEL_ENTERPRISE ||
      this.modelBasicId;
  }

  listTheses(area?: LegalArea): LegalThesisTemplate[] {
    return getThesesCatalog(area);
  }

  async listAnalyses(actor: AuthenticatedUser, caseId: string) {
    await this.caseAccess.assertCanReadCase(actor, caseId);

    return this.prisma.caseAnalysis.findMany({
      where: { caseId, organizationId: actor.organizationId },
      orderBy: { createdAt: 'desc' },
      take: 15,
      select: {
        id: true,
        status: true,
        modelId: true,
        selectedTheses: true,
        customPoints: true,
        discardedUnanchoredCount: true,
        inputTokens: true,
        outputTokens: true,
        durationMs: true,
        errorMessage: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  async getLatestAnalysis(actor: AuthenticatedUser, caseId: string) {
    await this.caseAccess.assertCanReadCase(actor, caseId);

    const latest = await this.prisma.caseAnalysis.findFirst({
      where: { caseId, organizationId: actor.organizationId },
      orderBy: { createdAt: 'desc' },
    });
    if (!latest) return null;

    if (latest.status !== CaseAnalysisStatus.COMPLETED) {
      const latestCompleted = await this.prisma.caseAnalysis.findFirst({
        where: {
          caseId,
          organizationId: actor.organizationId,
          status: CaseAnalysisStatus.COMPLETED,
        },
        orderBy: { createdAt: 'desc' },
      });
      if (latestCompleted) {
        return {
          ...latest,
          latestCompleted,
        };
      }
    }

    return latest;
  }

  private async resolveModelForOrganization(organizationId: string): Promise<{
    modelId: string;
    modelTier: 'ENTERPRISE' | 'STANDARD';
    plan: Plan;
    processingPaused: boolean;
    processingPausedReason: string | null;
  }> {
    if (this.quotaService) {
      const usage = await this.quotaService.getOrganizationUsage(organizationId);
      const isEnterprise = usage.plan === Plan.SCALE;
      return {
        modelId: isEnterprise ? this.modelEnterpriseId : this.modelBasicId,
        modelTier: isEnterprise ? 'ENTERPRISE' : 'STANDARD',
        plan: usage.plan,
        processingPaused: usage.processingPaused,
        processingPausedReason: usage.processingPausedReason,
      };
    }

    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        plan: true,
        processingPaused: true,
        processingPausedReason: true,
      },
    });
    const plan = org?.plan ?? Plan.TRIAL;
    const isEnterprise = plan === Plan.SCALE;
    return {
      modelId: isEnterprise ? this.modelEnterpriseId : this.modelBasicId,
      modelTier: isEnterprise ? 'ENTERPRISE' : 'STANDARD',
      plan,
      processingPaused: org?.processingPaused ?? false,
      processingPausedReason: org?.processingPausedReason ?? null,
    };
  }

  /**
   * Inicia a análise cruzada de forma assíncrona (HTTP 202 Accepted).
   * Em testes unitários, pode-se passar `{ runSynchronously: true }` para execução determinística.
   */
  async runAnalysis(
    actor: AuthenticatedUser,
    caseId: string,
    dto: RunCaseAnalysisDto,
    req?: Request,
    options?: { runSynchronously?: boolean },
  ) {
    const { legalCase } = await this.caseAccess.assertCanWriteCase(
      actor,
      caseId,
    );

    const orgModel = await this.resolveModelForOrganization(
      actor.organizationId,
    );
    if (orgModel.processingPaused) {
      throw new PlanLimitException({
        code: 'QUOTA_EXCEEDED',
        message:
          orgModel.processingPausedReason ||
          'Processamento de IA temporariamente pausado pelo teto mensal de custos da organização.',
        currentPlan: normalizePlanCode(orgModel.plan),
      });
    }

    const fullCase = await this.prisma.legalCase.findFirst({
      where: { id: caseId, organizationId: actor.organizationId },
      select: {
        id: true,
        title: true,
        cnjNumber: true,
        area: true,
        court: true,
        representingSide: true,
      },
    });

    if (!fullCase) {
      throw new NotFoundException('Processo não encontrado.');
    }

    const meetings = await this.prisma.meeting.findMany({
      where: {
        organizationId: actor.organizationId,
        caseId,
        status: MeetingStatus.COMPLETED,
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        title: true,
        hearingLabel: true,
        transcriptSegments: true,
        speakerLabels: true,
      },
    });

    const meetingsWithTranscript = meetings.filter((m) => {
      const segs = normalizeTranscriptSegments(m.transcriptSegments);
      return Boolean(segs && segs.length > 0);
    });

    if (meetingsWithTranscript.length === 0) {
      throw new BadRequestException(
        'É necessário ter ao menos 1 audiência concluída e transcrita neste processo para executar a análise cruzada.',
      );
    }

    const selectedTheses = resolveSelectedTheses(dto.thesisKeys ?? []);
    const customPoints = dto.customPoints?.trim() || null;

    if (selectedTheses.length === 0 && !customPoints) {
      throw new BadRequestException(
        'Selecione ao menos uma tese jurídica ou informe pontos controvertidos para guiar a análise.',
      );
    }

    // Proteção contra duplicidade concorrente e limpeza de jobs RUNNING órfãos (> 10 min)
    const activeRunning = await this.prisma.caseAnalysis.findFirst({
      where: {
        caseId,
        organizationId: actor.organizationId,
        status: CaseAnalysisStatus.RUNNING,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (activeRunning) {
      const ageMs = Date.now() - activeRunning.createdAt.getTime();
      if (ageMs < ORPHAN_RUNNING_TIMEOUT_MS) {
        return {
          id: activeRunning.id,
          caseId: activeRunning.caseId,
          status: activeRunning.status,
          modelId: activeRunning.modelId,
          createdAt: activeRunning.createdAt,
          alreadyRunning: true,
        };
      }

      await this.prisma.caseAnalysis.update({
        where: { id: activeRunning.id },
        data: {
          status: CaseAnalysisStatus.FAILED,
          errorMessage:
            'Análise interrompida por reinicialização do servidor. Execute novamente.',
        },
      });
    }

    const documents = await this.prisma.caseDocument.findMany({
      where: {
        organizationId: actor.organizationId,
        caseId,
        status: CaseDocumentStatus.READY,
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        docType: true,
        title: true,
        pageCount: true,
        extractedText: true,
        structuredClaims: true,
      },
    });

    const analysisRecord = await this.prisma.caseAnalysis.create({
      data: {
        organizationId: actor.organizationId,
        caseId,
        createdByUserId: actor.id,
        status: CaseAnalysisStatus.RUNNING,
        modelId: orgModel.modelId,
        selectedTheses: selectedTheses.map((t) => ({
          key: t.key,
          title: t.title,
          area: t.area,
          criteria: t.criteria,
        })) as unknown as Prisma.InputJsonValue,
        customPoints,
      },
    });

    const jobParams = {
      actor,
      legalCaseId: legalCase.id,
      fullCase,
      analysisRecordId: analysisRecord.id,
      modelId: orgModel.modelId,
      modelTier: orgModel.modelTier,
      meetings: meetingsWithTranscript,
      documents,
      selectedTheses,
      customPoints,
      req,
    };

    if (options?.runSynchronously) {
      return this.executeAnalysisJob(jobParams);
    }

    // Disparo assíncrono blindado: nunca deixa unhandled rejection
    void this.executeAnalysisJob(jobParams).catch((err: unknown) => {
      this.logger.warn(
        `[CaseAnalysis] Erro inesperado no worker background caseId=${caseId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });

    return {
      id: analysisRecord.id,
      caseId: analysisRecord.caseId,
      status: analysisRecord.status,
      modelId: analysisRecord.modelId,
      createdAt: analysisRecord.createdAt,
    };
  }

  /**
   * Executa o pipeline completo (RAG pgvector + Map-Reduce ou chamada direta + Verificador V2 + WebSocket).
   */
  async executeAnalysisJob(params: {
    actor: AuthenticatedUser;
    legalCaseId: string;
    fullCase: {
      id: string;
      title: string;
      cnjNumber: string | null;
      area: LegalArea;
      court: string;
      representingSide: string;
    };
    analysisRecordId: string;
    modelId: string;
    modelTier: 'ENTERPRISE' | 'STANDARD';
    meetings: MeetingForAnalysis[];
    documents: DocumentForAnalysis[];
    selectedTheses: LegalThesisTemplate[];
    customPoints: string | null;
    req?: Request;
  }) {
    const {
      actor,
      legalCaseId,
      fullCase,
      analysisRecordId,
      modelId,
      modelTier,
      meetings,
      documents,
      selectedTheses,
      customPoints,
      req,
    } = params;

    const startedAt = Date.now();
    const meetingAliasToId = new Map<string, string>();
    let totalInputTokens = 0;
    let totalOutputTokens = 0;

    try {
      const ragContext = await this.buildRagDocumentContext({
        organizationId: actor.organizationId,
        caseId: fullCase.id,
        documents,
        selectedTheses,
        customPoints,
      });

      const { fullText, totalChars, blocks } =
        this.buildTranscriptBlocksAndFullText({
          meetings,
          area: fullCase.area,
          meetingAliasToId,
        });

      const useMapReduce = totalChars > DIRECT_TRANSCRIPT_CHAR_LIMIT;
      let rawOutputText = '';

      if (!useMapReduce) {
        const promptText = this.assembleFinalPrompt({
          legalCase: fullCase,
          selectedTheses,
          customPoints,
          ragContextText: ragContext.text,
          transcriptSectionTitle: '=== AUDIÊNCIAS TRANSCRITAS (100% INTEGRAL) ===',
          transcriptBody: fullText,
        });

        const res = await this.invokeBedrock(modelId, promptText, 4000);
        rawOutputText = res.text;
        totalInputTokens += res.inputTokens;
        totalOutputTokens += res.outputTokens;
      } else {
        // Fase MAP: extrai fatos ancorados de 100% dos blocos (concorrência = 2)
        const mapOutputs: string[] = [];
        for (let i = 0; i < blocks.length; i += MAP_CONCURRENCY) {
          // Respeita Kill-Switch entre lotes do Map-Reduce
          const freshCheck = await this.resolveModelForOrganization(
            actor.organizationId,
          );
          if (freshCheck.processingPaused) {
            throw new Error(
              freshCheck.processingPausedReason ||
                'Processamento pausado pelo Kill-Switch durante a análise.',
            );
          }

          const batch = blocks.slice(i, i + MAP_CONCURRENCY);
          const batchResults = await Promise.all(
            batch.map(async (block) => {
              const mapPrompt = this.buildMapBlockPrompt({
                legalCase: fullCase,
                selectedTheses,
                customPoints,
                block,
              });
              const res = await this.invokeBedrock(
                this.modelBasicId,
                mapPrompt,
                2200,
              );
              totalInputTokens += res.inputTokens;
              totalOutputTokens += res.outputTokens;
              return `BLOCO ${block.blockIndex + 1}/${blocks.length} (${block.meetingAlias} · ${block.hearingLabel}):\n${res.text}`;
            }),
          );
          mapOutputs.push(...batchResults);
        }

        // Fase REDUCE / CONSOLIDAÇÃO usando o modelo do plano (Enterprise no Banca)
        const reducePrompt = this.assembleFinalPrompt({
          legalCase: fullCase,
          selectedTheses,
          customPoints,
          ragContextText: ragContext.text,
          transcriptSectionTitle:
            '=== FATOS EXTRAÍDOS DE 100% DOS BLOCOS DAS AUDIÊNCIAS (MAP-REDUCE) ===',
          transcriptBody: mapOutputs.join('\n\n---\n\n'),
        });

        const reduceRes = await this.invokeBedrock(modelId, reducePrompt, 4000);
        rawOutputText = reduceRes.text;
        totalInputTokens += reduceRes.inputTokens;
        totalOutputTokens += reduceRes.outputTokens;
      }

      const parsedJson = this.parseStrictJsonObject(rawOutputText);
      const verifiedResult: VerifiedCaseAnalysisResult =
        verifyAndNormalizeCrossAnalysis({
          rawModelOutput: parsedJson,
          meetings,
          documents,
          selectedTheses,
          meetingAliasToId,
        });

      verifiedResult.stats = {
        ...verifiedResult.stats,
        totalTranscriptChars: totalChars,
        transcriptCoveragePct: 100,
        mapBlocksProcessed: useMapReduce ? blocks.length : 1,
        usedMapReduce: useMapReduce,
        ragChunksUsed: ragContext.chunksUsed,
        ragMode: ragContext.mode,
        modelTier,
      };

      const durationMs = Date.now() - startedAt;

      const completed = await this.prisma.caseAnalysis.update({
        where: { id: analysisRecordId },
        data: {
          status: CaseAnalysisStatus.COMPLETED,
          modelId,
          result: verifiedResult as unknown as Prisma.InputJsonValue,
          discardedUnanchoredCount:
            verifiedResult.stats.discardedUnanchoredCount,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          durationMs,
          errorMessage: null,
        },
      });

      if (this.usageLedger) {
        await this.usageLedger
          .recordUsage({
            organizationId: actor.organizationId,
            eventType: UsageEventType.CASE_CROSS_ANALYSIS,
            modelId,
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            stageTimingsMs: { crossAnalysisMs: durationMs },
            discardedPromisesCount:
              verifiedResult.stats.discardedUnanchoredCount,
            checkKillSwitch: true,
          })
          .catch(() => undefined);
      }

      await this.caseAccess
        .recordAudit({
          organizationId: actor.organizationId,
          caseId: legalCaseId,
          userId: actor.id,
          action: CaseAuditAction.RUN_CROSS_ANALYSIS,
          resourceType: 'CASE',
          resourceId: completed.id,
          req,
          metadata: {
            meetingsCount: meetings.length,
            documentsCount: documents.length,
            usedMapReduce: useMapReduce,
            mapBlocksProcessed: useMapReduce ? blocks.length : 1,
            ragMode: ragContext.mode,
            modelTier,
            discardedUnanchoredCount:
              verifiedResult.stats.discardedUnanchoredCount,
            totalAnchoredFindings: verifiedResult.stats.totalAnchoredFindings,
          },
        })
        .catch(() => undefined);

      const secretRouting = await this.caseAccess
        .getCaseSecretRouting(legalCaseId, actor.organizationId)
        .catch(() => undefined);

      this.meetingsGateway?.emitCaseAnalysisCompleted(
        actor.id,
        actor.organizationId,
        {
          caseId: legalCaseId,
          analysisId: completed.id,
          status: 'COMPLETED',
          anchoredCount: verifiedResult.stats.totalAnchoredFindings,
          discardedUnanchoredCount:
            verifiedResult.stats.discardedUnanchoredCount,
        },
        secretRouting?.isSecretJustice
          ? {
              isSecretJustice: true,
              authorizedMemberUserIds: secretRouting.memberUserIds,
            }
          : undefined,
      );

      return completed;
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const message =
        error instanceof Error ? error.message : 'Falha na chamada ao Bedrock.';
      this.logger.warn(
        `[CaseAnalysis] Falha no cruzamento caseId=${legalCaseId}: ${message}`,
      );

      const fallbackIncidents = scanProceduralIncidents(meetings);
      const fallbackResult: VerifiedCaseAnalysisResult = {
        executiveOverview:
          'A síntese cruzada por IA não pôde ser concluída neste momento, mas os incidentes processuais determinísticos abaixo foram preservados.',
        documentContradictions: [],
        witnessContradictions: [],
        thesisMatrix: [],
        proceduralIncidents: fallbackIncidents,
        stats: {
          meetingsAnalyzed: meetings.length,
          documentsAnalyzed: documents.length,
          totalAnchoredFindings: fallbackIncidents.length,
          potentialConfessionsCount: 0,
          witnessContradictionsCount: 0,
          proceduralIncidentsCount: fallbackIncidents.length,
          discardedUnanchoredCount: 0,
          modelTier,
        },
      };

      const errorText =
        'Não foi possível concluir a análise por IA no Amazon Bedrock. Incidentes determinísticos preservados.';

      const failedRecord = await this.prisma.caseAnalysis.update({
        where: { id: analysisRecordId },
        data: {
          status: CaseAnalysisStatus.FAILED,
          result: fallbackResult as unknown as Prisma.InputJsonValue,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          durationMs,
          errorMessage: errorText,
        },
      });

      await this.caseAccess
        .recordAudit({
          organizationId: actor.organizationId,
          caseId: legalCaseId,
          userId: actor.id,
          action: CaseAuditAction.RUN_CROSS_ANALYSIS,
          resourceType: 'CASE',
          resourceId: failedRecord.id,
          req,
          metadata: {
            status: 'FAILED',
            meetingsCount: meetings.length,
            documentsCount: documents.length,
          },
        })
        .catch(() => undefined);

      const secretRouting = await this.caseAccess
        .getCaseSecretRouting(legalCaseId, actor.organizationId)
        .catch(() => undefined);

      this.meetingsGateway?.emitCaseAnalysisCompleted(
        actor.id,
        actor.organizationId,
        {
          caseId: legalCaseId,
          analysisId: failedRecord.id,
          status: 'FAILED',
          anchoredCount: fallbackIncidents.length,
          discardedUnanchoredCount: 0,
          errorMessage: errorText,
        },
        secretRouting?.isSecretJustice
          ? {
              isSecretJustice: true,
              authorizedMemberUserIds: secretRouting.memberUserIds,
            }
          : undefined,
      );

      return failedRecord;
    }
  }

  async reviewFinding(
    actor: AuthenticatedUser,
    caseId: string,
    analysisId: string,
    findingId: string,
    dto: ReviewCaseFindingDto,
    req?: Request,
  ) {
    await this.caseAccess.assertCanWriteCase(actor, caseId);

    const analysis = await this.prisma.caseAnalysis.findFirst({
      where: {
        id: analysisId,
        caseId,
        organizationId: actor.organizationId,
      },
      select: { id: true, findingReviews: true },
    });

    if (!analysis) {
      throw new NotFoundException('Análise probatória não encontrada.');
    }

    const cleanFindingId = findingId.trim();
    if (!cleanFindingId) {
      throw new BadRequestException('Informe findingId.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { name: true, email: true },
    });
    const reviewerName = user?.name?.trim() || user?.email || 'Advogado';
    const nowIso = new Date().toISOString();

    const currentMap: FindingReviewsMap =
      analysis.findingReviews &&
      typeof analysis.findingReviews === 'object' &&
      !Array.isArray(analysis.findingReviews)
        ? { ...(analysis.findingReviews as unknown as FindingReviewsMap) }
        : {};

    const entry: FindingReviewEntry = {
      verified: dto.verified,
      reviewedByUserId: actor.id,
      reviewedByName: reviewerName,
      reviewedAt: nowIso,
      ...(dto.note?.trim() ? { note: dto.note.trim().slice(0, 600) } : {}),
    };

    currentMap[cleanFindingId] = entry;

    await this.prisma.caseAnalysis.update({
      where: { id: analysis.id },
      data: {
        findingReviews: currentMap as unknown as Prisma.InputJsonValue,
      },
    });

    await this.caseAccess
      .recordAudit({
        organizationId: actor.organizationId,
        caseId,
        userId: actor.id,
        action: CaseAuditAction.VERIFY_FINDING,
        resourceType: 'CASE',
        resourceId: analysis.id,
        req,
        metadata: {
          findingId: cleanFindingId,
          verified: dto.verified,
        },
      })
      .catch(() => undefined);

    return {
      analysisId: analysis.id,
      findingId: cleanFindingId,
      review: entry,
      findingReviews: currentMap,
    };
  }

  private async invokeBedrock(
    modelId: string,
    promptText: string,
    maxTokens: number,
  ): Promise<{ text: string; inputTokens: number; outputTokens: number }> {
    const response = await this.bedrock.send(
      new ConverseCommand({
        modelId,
        system: [
          {
            text:
              'Você é um auditor jurídico forense especialista em Direito Brasileiro (CLT/CPC). ' +
              'Responda EXCLUSIVAMENTE em JSON estrito válido (sem markdown, sem comentários). ' +
              'REGRA ABSOLUTA ANTI-ALUCINAÇÃO: toda citação de áudio (verbatimQuote) DEVE ser copiada literalmente dos segmentos fornecidos, ' +
              'preservando fielmente negações ("não", "nunca", "jamais") e números/horários exatos, ' +
              'usando exatamente o meetingId e os segmentIds reais fornecidos no contexto. Nunca invente falas, páginas ou fatos.',
          },
        ],
        messages: [
          {
            role: 'user',
            content: [{ text: promptText }],
          },
        ],
        inferenceConfig: {
          maxTokens,
          temperature: 0.1,
        },
      }),
    );

    const text =
      response.output?.message?.content
        ?.map((block) => ('text' in block && block.text ? block.text : ''))
        .join('\n')
        .trim() ?? '';

    return {
      text,
      inputTokens: response.usage?.inputTokens ?? 0,
      outputTokens: response.usage?.outputTokens ?? 0,
    };
  }

  private buildTranscriptBlocksAndFullText(params: {
    meetings: MeetingForAnalysis[];
    area: LegalArea;
    meetingAliasToId: Map<string, string>;
  }): {
    fullText: string;
    totalChars: number;
    blocks: FormattedTranscriptBlock[];
  } {
    const { meetings, area, meetingAliasToId } = params;
    const allLines: string[] = [];
    const blocks: FormattedTranscriptBlock[] = [];
    let blockCounter = 0;

    meetings.forEach((m, idx) => {
      const alias = `M${idx + 1}`;
      meetingAliasToId.set(alias, m.id);
      meetingAliasToId.set(m.id, m.id);

      const segs = normalizeTranscriptSegments(m.transcriptSegments) ?? [];
      const labels = parseSpeakerLabels(m.speakerLabels);
      const hearingLabel = m.hearingLabel || m.title;
      const header = `AUDIÊNCIA alias="${alias}" meetingId="${m.id}" rotulo="${hearingLabel}"`;

      allLines.push(header);
      const formattedRows: string[] = [];
      for (const seg of segs) {
        const spkKey = seg.speaker?.trim() || 'Speaker 0';
        const label = labels?.[spkKey];
        const spkDisplay = label
          ? formatSpeakerChunkPrefix(label, area)
          : `[${spkKey}]`;
        const row = `[${alias}:${seg.id}] ${spkDisplay}: ${seg.text}`;
        formattedRows.push(row);
        allLines.push(row);
      }
      allLines.push('---');

      // Divide em blocos respeitando fronteira de segmento com overlap de 2 segmentos
      let cursor = 0;
      while (cursor < formattedRows.length) {
        const chunkRows: string[] = [header];
        let charCount = header.length;
        let end = cursor;
        while (end < formattedRows.length) {
          const nextRow = formattedRows[end];
          if (
            chunkRows.length > 1 &&
            charCount + nextRow.length + 1 > MAX_MAP_BLOCK_CHARS
          ) {
            break;
          }
          chunkRows.push(nextRow);
          charCount += nextRow.length + 1;
          end += 1;
        }
        blocks.push({
          blockIndex: blockCounter++,
          meetingAlias: alias,
          meetingId: m.id,
          hearingLabel,
          text: chunkRows.join('\n'),
        });
        if (end >= formattedRows.length) break;
        cursor = Math.max(cursor + 1, end - MAP_BLOCK_OVERLAP_SEGMENTS);
      }
    });

    const fullText = allLines.join('\n');
    return {
      fullText,
      totalChars: fullText.length,
      blocks,
    };
  }

  private async buildRagDocumentContext(params: {
    organizationId: string;
    caseId: string;
    documents: DocumentForAnalysis[];
    selectedTheses: LegalThesisTemplate[];
    customPoints: string | null;
  }): Promise<RagContextResult> {
    const { organizationId, caseId, documents, selectedTheses, customPoints } =
      params;

    if (documents.length === 0) {
      return {
        text: 'Nenhuma peça PDF cadastrada neste processo.',
        chunksUsed: 0,
        mode: 'LEXICAL_FALLBACK',
      };
    }

    const lines: string[] = [];
    const docById = new Map<string, DocumentForAnalysis>();
    for (const doc of documents) {
      docById.set(doc.id, doc);
      lines.push(
        `DOCUMENTO id="${doc.id}" tipo="${doc.docType}" titulo="${doc.title}" paginas=${doc.pageCount ?? 1}`,
      );
      const claimItems: unknown[] = Array.isArray(doc.structuredClaims)
        ? doc.structuredClaims
        : doc.structuredClaims &&
            typeof doc.structuredClaims === 'object' &&
            Array.isArray(
              (doc.structuredClaims as { items?: unknown[] }).items,
            )
          ? ((doc.structuredClaims as { items: unknown[] }).items ?? [])
          : [];
      if (claimItems.length > 0) {
        lines.push('  Alegações estruturadas da peça:');
        for (const claim of claimItems.slice(0, 15)) {
          if (claim && typeof claim === 'object') {
            const c = claim as Record<string, unknown>;
            const rawPage = c.pageNumber ?? c.page ?? 1;
            const page =
              typeof rawPage === 'number' || typeof rawPage === 'string'
                ? String(rawPage)
                : '1';
            const rawSummary = c.claim ?? c.text ?? c.summary;
            const summary =
              typeof rawSummary === 'string' ? rawSummary.trim() : '';
            if (summary) {
              lines.push(`    - [Pág. ${page}] ${summary.slice(0, 350)}`);
            }
          }
        }
      }
    }

    // 1 consulta pgvector por tese selecionada (+ customPoints se houver)
    const queries: string[] = selectedTheses.map(
      (t) => `${t.title}: ${t.criteria.join('; ')}`,
    );
    if (customPoints) {
      queries.push(customPoints);
    }

    const dedupChunks = new Map<
      string,
      { documentId: string; pageNumber: number; chunkIndex: number; content: string }
    >();

    for (const q of queries) {
      try {
        const hits = await this.caseDocuments.searchCaseDocumentChunks({
          organizationId,
          caseId,
          queryText: q.slice(0, 1000),
          limit: 8,
        });
        for (const hit of hits) {
          const key = `${hit.documentId}:${hit.pageNumber}:${hit.chunkIndex}`;
          if (!dedupChunks.has(key) && dedupChunks.size < MAX_RAG_CHUNKS) {
            dedupChunks.set(key, hit);
          }
        }
      } catch {
        // Degradação graciosa para fallback lexical abaixo
      }
    }

    if (dedupChunks.size > 0) {
      lines.push('', 'TRECHOS RECUPERADOS VIA BUSCA SEMÂNTICA (PGVECTOR):');
      for (const chunk of dedupChunks.values()) {
        const doc = docById.get(chunk.documentId);
        lines.push(
          `[Doc id="${chunk.documentId}" tipo="${doc?.docType ?? 'OUTRO'}" [[PAGE:${chunk.pageNumber}]]]: ${chunk.content.slice(0, 900)}`,
        );
      }
      return {
        text: lines.join('\n'),
        chunksUsed: dedupChunks.size,
        mode: 'PGVECTOR',
      };
    }

    // Fallback lexical por página [[PAGE:N]] priorizando DECISAO_SANEAMENTO, CONTESTACAO e PETICAO_INICIAL
    const queryKeywords = new Set(
      normalizeLegalText(queries.join(' '))
        .split(' ')
        .filter((w) => w.length >= 4),
    );

    const scoredPages: Array<{
      doc: DocumentForAnalysis;
      pageNumber: number;
      content: string;
      score: number;
    }> = [];

    for (const doc of documents) {
      const rawText = doc.extractedText ?? '';
      if (!rawText.trim()) continue;
      const pageRegex = /\[\[PAGE:(\d+)\]\]\s*([\s\S]*?)(?=\[\[PAGE:\d+\]\]|$)/g;
      let match: RegExpExecArray | null;
      let foundExplicitPages = false;
      const priorityBonus = DOC_TYPE_PRIORITY[doc.docType] ?? 1;

      while ((match = pageRegex.exec(rawText)) !== null) {
        foundExplicitPages = true;
        const pageNum = Number(match[1]);
        const content = match[2].trim();
        if (!content) continue;
        const norm = normalizeLegalText(content);
        let hits = 0;
        for (const kw of queryKeywords) {
          if (norm.includes(kw)) hits += 1;
        }
        scoredPages.push({
          doc,
          pageNumber: pageNum,
          content,
          score: hits * 3 + priorityBonus,
        });
      }

      if (!foundExplicitPages) {
        scoredPages.push({
          doc,
          pageNumber: 1,
          content: rawText.trim(),
          score: priorityBonus,
        });
      }
    }

    scoredPages.sort((a, b) => b.score - a.score);
    const selectedPages = scoredPages.slice(0, MAX_RAG_CHUNKS);
    lines.push('', 'TRECHOS RELEVANTES DAS PEÇAS (SELEÇÃO LEXICAL POR PÁGINA):');
    for (const p of selectedPages) {
      lines.push(
        `[Doc id="${p.doc.id}" tipo="${p.doc.docType}" [[PAGE:${p.pageNumber}]]]: ${p.content.slice(0, 1200)}`,
      );
    }

    return {
      text: lines.join('\n'),
      chunksUsed: selectedPages.length,
      mode: 'LEXICAL_FALLBACK',
    };
  }

  private buildMapBlockPrompt(params: {
    legalCase: {
      title: string;
      cnjNumber: string | null;
      area: LegalArea;
      court: string;
      representingSide: string;
    };
    selectedTheses: LegalThesisTemplate[];
    customPoints: string | null;
    block: FormattedTranscriptBlock;
  }): string {
    const { legalCase, selectedTheses, customPoints, block } = params;
    const thesesText = selectedTheses
      .map((t) => `- [${t.key}] ${t.title}: ${t.criteria.join(' | ')}`)
      .join('\n');

    return [
      `ETAPA MAP — EXTRAÇÃO DE FATOS ANCORADOS (BLOCO ${block.blockIndex + 1})`,
      `PROCESSO: ${legalCase.title} | ÁREA: ${legalCase.area} | POLO: ${legalCase.representingSide}`,
      'TESES ALVO:',
      thesesText || '(Pontos controvertidos livres)',
      ...(customPoints ? [`PONTOS CONTROVERTIDOS: ${customPoints}`] : []),
      '',
      'Extraia TODOS os fatos relevantes às teses, potenciais confissões do preposto/parte e declarações conflitantes presentes NESTE BLOCO.',
      'REGRA RÍGIDA: copie verbatimQuote literalmente do segmento (mantendo negações e horários exatos) e preserve o identificador [M#:S###].',
      'Retorne JSON: { "extractedFacts": [ { "meetingId": "M1", "segmentIds": ["S003"], "speaker": "...", "topic": "...", "verbatimQuote": "...", "potentialAdmission": true|false } ] }',
      '',
      block.text,
    ].join('\n');
  }

  private assembleFinalPrompt(params: {
    legalCase: {
      id: string;
      title: string;
      cnjNumber: string | null;
      area: LegalArea;
      court: string;
      representingSide: string;
    };
    selectedTheses: LegalThesisTemplate[];
    customPoints: string | null;
    ragContextText: string;
    transcriptSectionTitle: string;
    transcriptBody: string;
  }): string {
    const {
      legalCase,
      selectedTheses,
      customPoints,
      ragContextText,
      transcriptSectionTitle,
      transcriptBody,
    } = params;

    const lines: string[] = [
      `PROCESSO: ${legalCase.title} | CNJ: ${legalCase.cnjNumber || 'Não informado'}`,
      `ÁREA: ${legalCase.area} | TRIBUNAL: ${legalCase.court} | POLO REPRESENTADO PELO ESCRITÓRIO: ${legalCase.representingSide}`,
      '',
      '=== TESES JURÍDICAS E REQUISITOS PROBATÓRIOS ===',
    ];

    for (const thesis of selectedTheses) {
      lines.push(`Tese [${thesis.key}] ${thesis.title}:`);
      for (const crit of thesis.criteria) {
        lines.push(`  - ${crit}`);
      }
    }
    if (customPoints) {
      lines.push('PONTOS CONTROVERTIDOS ADICIONAIS (SANEAMENTO / ADVOGADO):');
      lines.push(customPoints);
    }

    lines.push('', '=== PEÇAS PROCESSUAIS (PDFs) ===', ragContextText);
    lines.push('', transcriptSectionTitle, transcriptBody);

    lines.push(
      '',
      '=== REGRAS DE LINGUAGEM INVESTIGATIVA (OBRIGATÓRIAS) ===',
      '- Use linguagem estritamente investigativa e não-conclusiva (nunca afirme "prova cabal", "mentira comprovada" ou conclusão jurídica definitiva).',
      '- Atribua cada fala EXATAMENTE ao papel real do falante indicado no segmento (nunca atribua a "preposto" uma fala de testemunha ou informante).',
      '- Copie verbatimQuote e documentExcerpt literalmente, preservando negações, quantificadores ("sempre"/"às vezes", "mais de"/"menos de") e números/horários.',
      '- Classifique findingCategory em exatamente um dos 6 valores: POSSIVEL_CONTRADICAO | DIVERGENCIA_TEMPORAL | DIVERGENCIA_NUMERICA | ADMISSAO_RELEVANTE | INFORMACAO_COMPLEMENTAR | CONTEXTO_INSUFICIENTE.',
      '',
      '=== FORMATO JSON ESTRITO DE SAÍDA ===',
      'Retorne APENAS um objeto JSON com as chaves:',
      '{',
      '  "executiveOverview": "Síntese investigativa preliminar em 2-4 frases (sem conclusões jurídicas definitivas).",',
      '  "documentContradictions": [',
      '    { "meetingId": "UUID ou M1", "segmentIds": ["S003"], "verbatimQuote": "citação literal exata da transcrição", "documentId": "UUID da peça", "documentPage": 1, "documentExcerpt": "trecho literal exata da página do PDF", "contradictionType": "POSSIVEL_CONFISSAO | CONTRADICAO_PECA | ADMISSAO_FAVORAVEL", "findingCategory": "POSSIVEL_CONTRADICAO | DIVERGENCIA_TEMPORAL | DIVERGENCIA_NUMERICA | ADMISSAO_RELEVANTE | INFORMACAO_COMPLEMENTAR | CONTEXTO_INSUFICIENTE", "divergenceReason": "motivo técnico curto da divergência (ex.: peça indica 18h00 vs. fala menciona 19h30)", "severity": "ALTA | MEDIA | BAIXA", "explanation": "explicação investigativa objetiva" }',
      '  ],',
      '  "witnessContradictions": [',
      '    { "topic": "tema da divergência", "findingCategory": "POSSIVEL_CONTRADICAO | DIVERGENCIA_TEMPORAL | DIVERGENCIA_NUMERICA | ADMISSAO_RELEVANTE | INFORMACAO_COMPLEMENTAR | CONTEXTO_INSUFICIENTE", "divergenceReason": "motivo técnico curto da divergência", "severity": "ALTA | MEDIA | BAIXA", "explanation": "por que as declarações merecem conferência", "statementA": { "meetingId": "UUID ou M1", "segmentIds": ["S003"], "verbatimQuote": "citação literal exata" }, "statementB": { "meetingId": "UUID ou M2", "segmentIds": ["S005"], "verbatimQuote": "citação literal exata" } }',
      '  ],',
      '  "thesisMatrix": [',
      '    { "thesisKey": "TRAB_HORAS_EXTRAS", "thesisTitle": "...", "criteria": [ { "criterion": "requisito exato", "status": "POSSIVEL_CONFISSAO | PROVADO | CONTRADITO | NAO_ABORDADO", "summary": "síntese probatória preliminar", "evidences": [ { "meetingId": "UUID ou M1", "segmentIds": ["S003"], "verbatimQuote": "citação literal exata" } ] } ] }',
      '  ]',
      '}',
    );

    return lines.join('\n');
  }

  private parseStrictJsonObject(raw: string): Record<string, unknown> {
    const cleaned = raw
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    const candidate =
      start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned;
    const parsed: unknown = JSON.parse(candidate);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON retornado pelo Bedrock não é um objeto.');
    }
    return parsed as Record<string, unknown>;
  }
}
