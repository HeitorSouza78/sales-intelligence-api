import {
  BedrockRuntimeClient,
  ConverseCommand,
} from '@aws-sdk/client-bedrock-runtime';
import {
  BadRequestException,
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
  LegalArea,
  MeetingStatus,
  Prisma,
  UsageEventType,
} from '@prisma/client';
import type { Request } from 'express';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { PlanLimitException } from '../billing/plan-limit.exception.js';
import { QuotaService } from '../billing/quota.service.js';
import { UsageLedgerService } from '../billing/usage-ledger.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CaseAccessService } from './case-access.service.js';
import {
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
const MAX_TRANSCRIPT_CHARS_IN_PROMPT = 36_000;
const MAX_DOCS_CHARS_IN_PROMPT = 16_000;

@Injectable()
export class CaseAnalysisService {
  private readonly logger = new Logger(CaseAnalysisService.name);
  private readonly bedrock: BedrockRuntimeClient;
  private readonly modelId: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly caseAccess: CaseAccessService,
    private readonly caseDocuments: CaseDocumentsService,
    config: ConfigService,
    @Optional() private readonly quotaService?: QuotaService,
    @Optional() private readonly usageLedger?: UsageLedgerService,
    @Optional() bedrockClient?: BedrockRuntimeClient,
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
    this.modelId =
      config.get<string>('BEDROCK_MODEL_BASIC') ||
      process.env.BEDROCK_MODEL_BASIC ||
      DEFAULT_BEDROCK_MODEL_BASIC;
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

    return this.prisma.caseAnalysis.findFirst({
      where: { caseId, organizationId: actor.organizationId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async runAnalysis(
    actor: AuthenticatedUser,
    caseId: string,
    dto: RunCaseAnalysisDto,
    req?: Request,
  ) {
    const { legalCase } = await this.caseAccess.assertCanReadCase(
      actor,
      caseId,
    );

    if (this.quotaService) {
      const usage = await this.quotaService.getOrganizationUsage(
        actor.organizationId,
      );
      if (usage.processingPaused) {
        throw new PlanLimitException({
          code: 'QUOTA_EXCEEDED',
          message:
            usage.processingPausedReason ||
            'Processamento de IA temporariamente pausado pelo teto mensal de custos da organização.',
          currentPlan: usage.plan,
        });
      }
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

    const selectedTheses = resolveSelectedTheses(dto.thesisKeys ?? []);
    const customPoints = dto.customPoints?.trim() || null;

    if (selectedTheses.length === 0 && !customPoints) {
      throw new BadRequestException(
        'Selecione ao menos uma tese jurídica ou informe pontos controvertidos para guiar a análise.',
      );
    }

    const analysisRecord = await this.prisma.caseAnalysis.create({
      data: {
        organizationId: actor.organizationId,
        caseId,
        createdByUserId: actor.id,
        status: CaseAnalysisStatus.RUNNING,
        modelId: this.modelId,
        selectedTheses: selectedTheses.map((t) => ({
          key: t.key,
          title: t.title,
          area: t.area,
          criteria: t.criteria,
        })) as unknown as Prisma.InputJsonValue,
        customPoints,
      },
    });

    const startedAt = Date.now();
    const meetingAliasToId = new Map<string, string>();
    const promptText = await this.buildCrossAnalysisPrompt({
      organizationId: actor.organizationId,
      legalCase: fullCase,
      meetings: meetingsWithTranscript,
      documents,
      selectedTheses,
      customPoints,
      meetingAliasToId,
    });

    try {
      const response = await this.bedrock.send(
        new ConverseCommand({
          modelId: this.modelId,
          system: [
            {
              text:
                'Você é um auditor jurídico forense especialista em Direito Brasileiro (CLT/CPC). ' +
                'Responda EXCLUSIVAMENTE em JSON estrito válido (sem markdown, sem comentários). ' +
                'REGRA ABSOLUTA ANTI-ALUCINAÇÃO: toda citação de áudio (verbatimQuote) DEVE ser copiada literalmente dos segmentos fornecidos, ' +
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
            maxTokens: 4000,
            temperature: 0.1,
          },
        }),
      );

      const rawOutputText =
        response.output?.message?.content
          ?.map((block) => ('text' in block && block.text ? block.text : ''))
          .join('\n')
          .trim() ?? '';

      const parsedJson = this.parseStrictJsonObject(rawOutputText);
      const verifiedResult: VerifiedCaseAnalysisResult =
        verifyAndNormalizeCrossAnalysis({
          rawModelOutput: parsedJson,
          meetings: meetingsWithTranscript,
          documents,
          selectedTheses,
          meetingAliasToId,
        });

      const durationMs = Date.now() - startedAt;
      const inputTokens = response.usage?.inputTokens ?? 0;
      const outputTokens = response.usage?.outputTokens ?? 0;

      const completed = await this.prisma.caseAnalysis.update({
        where: { id: analysisRecord.id },
        data: {
          status: CaseAnalysisStatus.COMPLETED,
          result: verifiedResult as unknown as Prisma.InputJsonValue,
          discardedUnanchoredCount:
            verifiedResult.stats.discardedUnanchoredCount,
          inputTokens,
          outputTokens,
          durationMs,
          errorMessage: null,
        },
      });

      if (this.usageLedger) {
        await this.usageLedger
          .recordUsage({
            organizationId: actor.organizationId,
            eventType: UsageEventType.CASE_CROSS_ANALYSIS,
            modelId: this.modelId,
            inputTokens,
            outputTokens,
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
          caseId: legalCase.id,
          userId: actor.id,
          action: CaseAuditAction.RUN_CROSS_ANALYSIS,
          resourceType: 'CASE',
          resourceId: completed.id,
          req,
          metadata: {
            meetingsCount: meetingsWithTranscript.length,
            documentsCount: documents.length,
            discardedUnanchoredCount:
              verifiedResult.stats.discardedUnanchoredCount,
            totalAnchoredFindings: verifiedResult.stats.totalAnchoredFindings,
          },
        })
        .catch(() => undefined);

      return completed;
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const message =
        error instanceof Error ? error.message : 'Falha na chamada ao Bedrock.';
      this.logger.warn(
        `[CaseAnalysis] Falha no cruzamento caseId=${caseId}: ${message}`,
      );

      // Mesmo em falha de IA, preserva os incidentes processuais detectados deterministicamente
      const fallbackIncidents = scanProceduralIncidents(meetingsWithTranscript);
      const fallbackResult: VerifiedCaseAnalysisResult = {
        executiveOverview:
          'A síntese cruzada por IA não pôde ser concluída neste momento, mas os incidentes processuais determinísticos abaixo foram preservados.',
        documentContradictions: [],
        witnessContradictions: [],
        thesisMatrix: [],
        proceduralIncidents: fallbackIncidents,
        stats: {
          meetingsAnalyzed: meetingsWithTranscript.length,
          documentsAnalyzed: documents.length,
          totalAnchoredFindings: fallbackIncidents.length,
          potentialConfessionsCount: 0,
          witnessContradictionsCount: 0,
          proceduralIncidentsCount: fallbackIncidents.length,
          discardedUnanchoredCount: 0,
        },
      };

      const failedRecord = await this.prisma.caseAnalysis.update({
        where: { id: analysisRecord.id },
        data: {
          status: CaseAnalysisStatus.FAILED,
          result: fallbackResult as unknown as Prisma.InputJsonValue,
          durationMs,
          errorMessage:
            'Não foi possível concluir a análise por IA no Amazon Bedrock. Incidentes determinísticos preservados.',
        },
      });

      await this.caseAccess
        .recordAudit({
          organizationId: actor.organizationId,
          caseId: legalCase.id,
          userId: actor.id,
          action: CaseAuditAction.RUN_CROSS_ANALYSIS,
          resourceType: 'CASE',
          resourceId: failedRecord.id,
          req,
          metadata: {
            status: 'FAILED',
            meetingsCount: meetingsWithTranscript.length,
            documentsCount: documents.length,
          },
        })
        .catch(() => undefined);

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
    await this.caseAccess.assertCanReadCase(actor, caseId);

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

  private async buildCrossAnalysisPrompt(params: {
    organizationId: string;
    legalCase: {
      id: string;
      title: string;
      cnjNumber: string | null;
      area: LegalArea;
      court: string;
      representingSide: string;
    };
    meetings: Array<{
      id: string;
      title: string;
      hearingLabel: string | null;
      transcriptSegments: unknown;
      speakerLabels: unknown;
    }>;
    documents: Array<{
      id: string;
      docType: string;
      title: string;
      pageCount: number | null;
      extractedText: string | null;
      structuredClaims: unknown;
    }>;
    selectedTheses: LegalThesisTemplate[];
    customPoints: string | null;
    meetingAliasToId: Map<string, string>;
  }): Promise<string> {
    const {
      legalCase,
      meetings,
      documents,
      selectedTheses,
      customPoints,
      meetingAliasToId,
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
      lines.push(`PONTOS CONTROVERTIDOS ADICIONAIS (SANEAMENTO / ADVOGADO):`);
      lines.push(customPoints);
    }

    lines.push('', '=== PEÇAS PROCESSUAIS (PDFs) ===');
    let docsBudget = MAX_DOCS_CHARS_IN_PROMPT;
    const semanticQuery = [
      ...selectedTheses.map((t) => `${t.title}: ${t.criteria.join('; ')}`),
      customPoints ?? '',
    ]
      .join(' ')
      .trim();

    let semanticChunksText = '';
    if (documents.length > 0 && semanticQuery) {
      try {
        const hits = await this.caseDocuments.searchCaseDocumentChunks({
          organizationId: params.organizationId,
          caseId: legalCase.id,
          queryText: semanticQuery.slice(0, 1000),
          limit: 6,
        });
        if (hits.length > 0) {
          semanticChunksText = hits
            .map(
              (h) =>
                `[Doc ${h.documentId} | Pág. ${h.pageNumber}]: ${h.content.slice(0, 450)}`,
            )
            .join('\n');
        }
      } catch {
        // Degradação graciosa: usa extractedText abaixo
      }
    }

    if (documents.length === 0) {
      lines.push('Nenhuma peça PDF cadastrada neste processo.');
    } else {
      for (const doc of documents) {
        if (docsBudget <= 0) break;
        const header = `DOCUMENTO id="${doc.id}" tipo="${doc.docType}" titulo="${doc.title}" paginas=${doc.pageCount ?? 1}`;
        const rawText = (doc.extractedText ?? '').slice(
          0,
          Math.min(docsBudget, 5000),
        );
        docsBudget -= rawText.length;
        lines.push(header, rawText, '---');
      }
      if (semanticChunksText) {
        lines.push('TRECHOS SEMÂNTICOS RELEVANTES:', semanticChunksText);
      }
    }

    lines.push('', '=== AUDIÊNCIAS TRANSCRITAS (MULTI-VÍDEO) ===');
    let transcriptBudget = MAX_TRANSCRIPT_CHARS_IN_PROMPT;
    meetings.forEach((m, idx) => {
      const alias = `M${idx + 1}`;
      meetingAliasToId.set(alias, m.id);
      meetingAliasToId.set(m.id, m.id);

      const segs = normalizeTranscriptSegments(m.transcriptSegments) ?? [];
      const labels = parseSpeakerLabels(m.speakerLabels);
      lines.push(
        `AUDIÊNCIA alias="${alias}" meetingId="${m.id}" rotulo="${m.hearingLabel || m.title}"`,
      );
      for (const seg of segs) {
        if (transcriptBudget <= 0) break;
        const spkKey = seg.speaker?.trim() || 'Speaker 0';
        const label = labels?.[spkKey];
        const spkDisplay = label
          ? formatSpeakerChunkPrefix(label, legalCase.area)
          : `[${spkKey}]`;
        const row = `[${alias}:${seg.id}] ${spkDisplay}: ${seg.text}`;
        transcriptBudget -= row.length;
        lines.push(row);
      }
      lines.push('---');
    });

    lines.push(
      '',
      '=== FORMATO JSON ESTRITO DE SAÍDA ===',
      'Retorne APENAS um objeto JSON com as chaves:',
      '{',
      '  "executiveOverview": "Síntese objetiva em 2-4 frases.",',
      '  "documentContradictions": [',
      '    { "meetingId": "UUID ou M1", "segmentIds": ["S003"], "verbatimQuote": "citação literal exata da transcrição", "documentId": "UUID da peça", "documentPage": 1, "documentExcerpt": "trecho literal da página do PDF", "contradictionType": "POSSIVEL_CONFISSAO | CONTRADICAO_PECA | ADMISSAO_FAVORAVEL", "severity": "ALTA | MEDIA | BAIXA", "explanation": "explicação jurídica objetiva" }',
      '  ],',
      '  "witnessContradictions": [',
      '    { "topic": "tema da divergência", "severity": "ALTA | MEDIA | BAIXA", "explanation": "por que se contradizem", "statementA": { "meetingId": "UUID ou M1", "segmentIds": ["S003"], "verbatimQuote": "citação literal exata" }, "statementB": { "meetingId": "UUID ou M2", "segmentIds": ["S005"], "verbatimQuote": "citação literal exata" } }',
      '  ],',
      '  "thesisMatrix": [',
      '    { "thesisKey": "TRAB_HORAS_EXTRAS", "thesisTitle": "...", "criteria": [ { "criterion": "requisito exato", "status": "POSSIVEL_CONFISSAO | PROVADO | CONTRADITO | NAO_ABORDADO", "summary": "síntese probatória", "evidences": [ { "meetingId": "UUID ou M1", "segmentIds": ["S003"], "verbatimQuote": "citação literal exata" } ] } ] }',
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
