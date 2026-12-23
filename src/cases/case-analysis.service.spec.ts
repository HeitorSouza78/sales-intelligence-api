import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  CaseAnalysisStatus,
  CaseAuditAction,
  CaseDocumentType,
  LegalArea,
  UsageEventType,
  UserRole,
} from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CaseAnalysisService } from './case-analysis.service';

describe('CaseAnalysisService (Fase 3 — Cruzamento Multi-Vídeo × PDFs)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function buildHarness(overrides?: {
    meetings?: unknown[];
    documents?: unknown[];
    assertCanReadCase?: ReturnType<typeof vi.fn>;
    bedrockResponseJson?: Record<string, unknown>;
    bedrockSendImpl?: ReturnType<typeof vi.fn>;
    searchChunksImpl?: ReturnType<typeof vi.fn>;
    plan?: string;
    configValues?: Record<string, string>;
    existingRunningAnalysis?: Record<string, unknown> | null;
  }) {
    const prisma = {
      legalCase: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'case-1',
          title: 'Silva vs. Omega',
          cnjNumber: '0010555-88.2025.5.15.0001',
          area: LegalArea.TRABALHISTA,
          court: 'TRT_15',
          representingSide: 'AUTOR',
        }),
      },
      meeting: {
        findMany: vi.fn().mockResolvedValue(
          overrides?.meetings ?? [
            {
              id: 'm-1',
              title: 'Audiência 1',
              hearingLabel: 'Depoimento Preposto',
              speakerLabels: {
                'Speaker 1': {
                  name: 'João Silva',
                  role: 'PREPOSTO_REU',
                  evidentiaryWeight: 'CONFESSION_CAPABLE',
                },
              },
              transcriptSegments: [
                {
                  id: 'S001',
                  startSeconds: 12,
                  endSeconds: 20,
                  speaker: 'Speaker 1',
                  text: 'O reclamante trabalhava sem registro de ponto nas sextas-feiras.',
                },
              ],
            },
          ],
        ),
      },
      caseDocument: {
        findMany: vi.fn().mockResolvedValue(
          overrides?.documents ?? [
            {
              id: 'doc-1',
              docType: CaseDocumentType.CONTESTACAO,
              title: 'Contestação',
              pageCount: 1,
              extractedText:
                '[[PAGE:1]] Toda jornada era registrada em ponto biométrico.',
              structuredClaims: null,
            },
          ],
        ),
      },
      caseAnalysis: {
        create: vi.fn().mockImplementation(({ data }) =>
          Promise.resolve({
            id: 'an-1',
            createdAt: new Date('2026-04-01T12:00:00Z'),
            ...data,
          }),
        ),
        update: vi.fn().mockImplementation(({ data }) =>
          Promise.resolve({
            id: 'an-1',
            ...data,
          }),
        ),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findFirst: vi.fn().mockImplementation(({ where }) => {
          if (where?.status === CaseAnalysisStatus.RUNNING) {
            return Promise.resolve(overrides?.existingRunningAnalysis ?? null);
          }
          return Promise.resolve({
            id: 'an-1',
            findingReviews: {},
          });
        }),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          name: 'Dr. Sócio Revisor',
          email: 'socio@escritorio.com',
        }),
      },
    };

    const assertCanReadCase =
      overrides?.assertCanReadCase ??
      vi.fn().mockResolvedValue({ legalCase: { id: 'case-1' } });
    const caseAccess = {
      assertCanReadCase,
      assertCanWriteCase: assertCanReadCase,
      recordAudit: vi.fn().mockResolvedValue(undefined),
      getCaseSecretRouting: vi.fn().mockResolvedValue({
        isSecretJustice: false,
        memberUserIds: ['u-1'],
      }),
    };

    const caseDocuments = {
      searchCaseDocumentChunks:
        overrides?.searchChunksImpl ?? vi.fn().mockResolvedValue([]),
    };

    const configValues: Record<string, string> = {
      BEDROCK_MODEL_BASIC: 'amazon.nova-lite-v1:0',
      BEDROCK_MODEL_ENTERPRISE: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
      ...overrides?.configValues,
    };

    const config = {
      get: vi.fn().mockImplementation((key: string) => configValues[key] ?? ''),
    };

    const quotaService = {
      getOrganizationUsage: vi.fn().mockResolvedValue({
        plan: overrides?.plan ?? 'GROWTH',
        processingPaused: false,
      }),
    };

    const usageLedger = {
      recordUsage: vi.fn().mockResolvedValue({
        estimatedCostUsdCents: 1,
        estimatedCostBrlCents: 5,
        killSwitchTriggered: false,
      }),
    };

    const bedrockClient = {
      send:
        overrides?.bedrockSendImpl ??
        vi.fn().mockResolvedValue({
          output: {
            message: {
              content: [
                {
                  text: JSON.stringify(
                    overrides?.bedrockResponseJson ?? {
                      executiveOverview: 'Confissão potencial detectada.',
                      documentContradictions: [
                        {
                          meetingId: 'M1',
                          segmentIds: ['S001'],
                          verbatimQuote:
                            'O reclamante trabalhava sem registro de ponto nas sextas-feiras.',
                          documentId: 'doc-1',
                          documentPage: 1,
                          documentExcerpt:
                            'Toda jornada era registrada em ponto biométrico.',
                          contradictionType: 'POSSIVEL_CONFISSAO',
                          severity: 'ALTA',
                          explanation: 'Preposto contradisse a contestação.',
                        },
                      ],
                      witnessContradictions: [],
                      thesisMatrix: [],
                    },
                  ),
                },
              ],
            },
          },
          usage: { inputTokens: 850, outputTokens: 320 },
        }),
    };

    const meetingsGateway = {
      emitCaseAnalysisCompleted: vi.fn(),
    };

    const service = new CaseAnalysisService(
      prisma as never,
      caseAccess as never,
      caseDocuments as never,
      config as never,
      quotaService as never,
      usageLedger as never,
      bedrockClient as never,
      meetingsGateway as never,
    );

    return {
      service,
      prisma,
      caseAccess,
      usageLedger,
      bedrockClient,
      caseDocuments,
      meetingsGateway,
    };
  }

  it('respeita ACL de Segredo de Justiça (403 para não-membro)', async () => {
    const { service } = buildHarness({
      assertCanReadCase: vi
        .fn()
        .mockRejectedValue(new ForbiddenException('Sigilo')),
    });

    await expect(
      service.runAnalysis(
        {
          id: 'u-outsider',
          role: UserRole.SELLER,
          organizationId: 'org-1',
          plan: 'GROWTH',
        },
        'case-1',
        { thesisKeys: ['TRAB_HORAS_EXTRAS'] },
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejeita com 400 BadRequestException quando não há audiência concluída e transcrita', async () => {
    const { service } = buildHarness({ meetings: [] });

    await expect(
      service.runAnalysis(
        {
          id: 'u-1',
          role: UserRole.MANAGER,
          organizationId: 'org-1',
          plan: 'GROWTH',
        },
        'case-1',
        { thesisKeys: ['TRAB_HORAS_EXTRAS'] },
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('executa análise cruzada, grava UsageLedger(CASE_CROSS_ANALYSIS) e audita RUN_CROSS_ANALYSIS', async () => {
    const { service, usageLedger, caseAccess } = buildHarness();

    const completed = await service.runAnalysis(
      {
        id: 'u-1',
        role: UserRole.MANAGER,
        organizationId: 'org-1',
        plan: 'GROWTH',
      },
      'case-1',
      { thesisKeys: ['TRAB_HORAS_EXTRAS'] },
      undefined,
      { runSynchronously: true },
    );

    expect(completed.status).toBe(CaseAnalysisStatus.COMPLETED);
    expect(usageLedger.recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        eventType: UsageEventType.CASE_CROSS_ANALYSIS,
        inputTokens: 850,
        outputTokens: 320,
      }),
    );
    expect(caseAccess.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        caseId: 'case-1',
        action: CaseAuditAction.RUN_CROSS_ANALYSIS,
      }),
    );
  });

  it('Fase 6B: transcrição longa (> 60k chars) ativa Map-Reduce com 100% de cobertura e captura confissão no final', async () => {
    // Gera 300 segmentos (~66.000 caracteres), com a confissão real no último segmento S300
    const longSegments = Array.from({ length: 299 }, (_, idx) => ({
      id: `S${String(idx + 1).padStart(3, '0')}`,
      startSeconds: idx * 10,
      endSeconds: idx * 10 + 9,
      speaker: 'Speaker 1',
      text: `Trecho longo de instrução processual número ${idx + 1} descrevendo a rotina administrativa padrão do setor de logística e operações diárias da unidade de Campinas sem intercorrências relevantes.`,
    }));
    longSegments.push({
      id: 'S300',
      startSeconds: 3000,
      endSeconds: 3015,
      speaker: 'Speaker 1',
      text: 'Confirmo expressamente que o reclamante trabalhava sem registro de ponto todos os sábados.',
    });

    const bedrockSendImpl = vi.fn().mockImplementation((cmd: { input?: { messages?: Array<{ content?: Array<{ text?: string }> }> } }) => {
      const promptText = cmd?.input?.messages?.[0]?.content?.[0]?.text ?? '';
      // Se for chamada Reduce (consolidação final)
      if (promptText.includes('CONSOLIDAR') || promptText.includes('FORMATO JSON ESTRITO DE SAÍDA')) {
        return Promise.resolve({
          output: {
            message: {
              content: [
                {
                  text: JSON.stringify({
                    executiveOverview: 'Confissão no final da audiência longa capturada via Map-Reduce.',
                    documentContradictions: [
                      {
                        meetingId: 'M1',
                        segmentIds: ['S300'],
                        verbatimQuote:
                          'Confirmo expressamente que o reclamante trabalhava sem registro de ponto todos os sábados.',
                        documentId: 'doc-1',
                        documentPage: 1,
                        documentExcerpt:
                          'Toda jornada era registrada em ponto biométrico.',
                        contradictionType: 'POSSIVEL_CONFISSAO',
                        severity: 'ALTA',
                        explanation: 'Preposto confessou ausência de ponto aos sábados.',
                      },
                    ],
                    witnessContradictions: [],
                    thesisMatrix: [],
                  }),
                },
              ],
            },
          },
          usage: { inputTokens: 1200, outputTokens: 400 },
        });
      }
      // Chamada Map de bloco
      const hasS300 = promptText.includes('[S300]');
      return Promise.resolve({
        output: {
          message: {
            content: [
              {
                text: JSON.stringify({
                  documentContradictions: hasS300
                    ? [
                        {
                          meetingId: 'M1',
                          segmentIds: ['S300'],
                          verbatimQuote:
                            'Confirmo expressamente que o reclamante trabalhava sem registro de ponto todos os sábados.',
                          documentId: 'doc-1',
                          documentPage: 1,
                          documentExcerpt:
                            'Toda jornada era registrada em ponto biométrico.',
                          contradictionType: 'POSSIVEL_CONFISSAO',
                          severity: 'ALTA',
                          explanation: 'Confissão no bloco final.',
                        },
                      ]
                    : [],
                  witnessStatements: [],
                  thesisEvidences: [],
                }),
              },
            ],
          },
        },
        usage: { inputTokens: 900, outputTokens: 200 },
      });
    });

    const { service } = buildHarness({
      meetings: [
        {
          id: 'm-long',
          title: 'Audiência Longa 2h',
          hearingLabel: 'Instrução Completa',
          speakerLabels: {
            'Speaker 1': {
              name: 'João Preposto',
              role: 'PREPOSTO_REU',
              evidentiaryWeight: 'CONFESSION_CAPABLE',
            },
          },
          transcriptSegments: longSegments,
        },
      ],
      bedrockSendImpl,
    });

    const completed = await service.runAnalysis(
      {
        id: 'u-1',
        role: UserRole.MANAGER,
        organizationId: 'org-1',
        plan: 'GROWTH',
      },
      'case-1',
      { thesisKeys: ['TRAB_HORAS_EXTRAS'] },
      undefined,
      { runSynchronously: true },
    );

    expect(completed.status).toBe(CaseAnalysisStatus.COMPLETED);
    const result = completed.result as {
      documentContradictions: Array<{ videoQuote: { segmentIds: string[] } }>;
      stats: {
        usedMapReduce?: boolean;
        transcriptCoveragePct?: number;
        mapBlocksProcessed?: number;
        totalTranscriptChars?: number;
      };
    };
    expect(result.stats.usedMapReduce).toBe(true);
    expect(result.stats.transcriptCoveragePct).toBe(100);
    expect(result.stats.mapBlocksProcessed).toBeGreaterThanOrEqual(3);
    expect(result.stats.totalTranscriptChars).toBeGreaterThan(60_000);
    expect(result.documentContradictions).toHaveLength(1);
    expect(result.documentContradictions[0].videoQuote.segmentIds).toContain('S300');
    // Map calls + 1 Reduce call
    expect(bedrockSendImpl.mock.calls.length).toBe(
      (result.stats.mapBlocksProcessed ?? 0) + 1,
    );
  });

  it('Fase 6B: RAG pgvector por tese seleciona chunks relevantes e ativa LEXICAL_FALLBACK quando pgvector retorna vazio', async () => {
    const searchChunksImpl = vi.fn().mockResolvedValue([
      {
        id: 'ch-1',
        documentId: 'doc-1',
        docType: CaseDocumentType.CONTESTACAO,
        documentTitle: 'Contestação',
        pageNumber: 1,
        content: 'Toda jornada era registrada em ponto biométrico.',
        similarity: 0.89,
      },
    ]);

    const { service: pgvectorService, caseDocuments } = buildHarness({
      searchChunksImpl,
    });

    const pgvectorCompleted = await pgvectorService.runAnalysis(
      {
        id: 'u-1',
        role: UserRole.MANAGER,
        organizationId: 'org-1',
        plan: 'GROWTH',
      },
      'case-1',
      { thesisKeys: ['TRAB_HORAS_EXTRAS'] },
      undefined,
      { runSynchronously: true },
    );

    expect(caseDocuments.searchCaseDocumentChunks).toHaveBeenCalled();
    const pgStats = (pgvectorCompleted.result as { stats: { ragMode?: string; ragChunksUsed?: number } }).stats;
    expect(pgStats.ragMode).toBe('PGVECTOR');
    expect(pgStats.ragChunksUsed).toBe(1);

    // Agora testa fallback lexical quando pgvector retorna vazio
    const { service: fallbackService } = buildHarness({
      searchChunksImpl: vi.fn().mockResolvedValue([]),
    });

    const fallbackCompleted = await fallbackService.runAnalysis(
      {
        id: 'u-1',
        role: UserRole.MANAGER,
        organizationId: 'org-1',
        plan: 'GROWTH',
      },
      'case-1',
      { thesisKeys: ['TRAB_HORAS_EXTRAS'] },
      undefined,
      { runSynchronously: true },
    );

    const fbStats = (fallbackCompleted.result as { stats: { ragMode?: string; ragChunksUsed?: number } }).stats;
    expect(fbStats.ragMode).toBe('LEXICAL_FALLBACK');
    expect(fbStats.ragChunksUsed).toBeGreaterThanOrEqual(1);
  });

  it('Fase 6B: plano SCALE (Banca) utiliza BEDROCK_MODEL_ENTERPRISE e plano GROWTH (Escritório) utiliza BEDROCK_MODEL_BASIC', async () => {
    const { service: scaleService, bedrockClient: scaleBedrock } = buildHarness({
      plan: 'SCALE',
    });

    const scaleRes = await scaleService.runAnalysis(
      {
        id: 'u-1',
        role: UserRole.MANAGER,
        organizationId: 'org-1',
        plan: 'SCALE',
      },
      'case-1',
      { thesisKeys: ['TRAB_HORAS_EXTRAS'] },
      undefined,
      { runSynchronously: true },
    );

    const scaleCmd = scaleBedrock.send.mock.calls[0]?.[0] as {
      input?: { modelId?: string };
    };
    expect(scaleCmd?.input?.modelId).toBe(
      'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
    );
    expect(
      (scaleRes.result as { stats: { modelTier?: string } }).stats.modelTier,
    ).toBe('ENTERPRISE');

    const { service: growthService, bedrockClient: growthBedrock } = buildHarness({
      plan: 'GROWTH',
    });

    const growthRes = await growthService.runAnalysis(
      {
        id: 'u-1',
        role: UserRole.MANAGER,
        organizationId: 'org-1',
        plan: 'GROWTH',
      },
      'case-1',
      { thesisKeys: ['TRAB_HORAS_EXTRAS'] },
      undefined,
      { runSynchronously: true },
    );

    const growthCmd = growthBedrock.send.mock.calls[0]?.[0] as {
      input?: { modelId?: string };
    };
    expect(growthCmd?.input?.modelId).toBe('amazon.nova-lite-v1:0');
    expect(
      (growthRes.result as { stats: { modelTier?: string } }).stats.modelTier,
    ).toBe('STANDARD');
  });

  it('Fase 6B: execução assíncrona (202) retorna RUNNING imediatamente, impede duplicidade e emite WebSocket case.analysis_completed ao finalizar', async () => {
    const { service, meetingsGateway, prisma } = buildHarness();

    const accepted = await service.runAnalysis(
      {
        id: 'u-1',
        role: UserRole.MANAGER,
        organizationId: 'org-1',
        plan: 'GROWTH',
      },
      'case-1',
      { thesisKeys: ['TRAB_HORAS_EXTRAS'] },
    );

    expect(accepted.status).toBe(CaseAnalysisStatus.RUNNING);
    expect(accepted.id).toBe('an-1');

    // Aguarda o tick assíncrono do setImmediate finalizar o job em background
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(prisma.caseAnalysis.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'an-1' },
        data: expect.objectContaining({
          status: CaseAnalysisStatus.COMPLETED,
        }),
      }),
    );
    expect(meetingsGateway.emitCaseAnalysisCompleted).toHaveBeenCalledWith(
      'u-1',
      'org-1',
      expect.objectContaining({
        caseId: 'case-1',
        analysisId: 'an-1',
        status: CaseAnalysisStatus.COMPLETED,
      }),
      undefined,
    );

    // Anti-duplicidade: se já existe job RUNNING recente (< 10 min), reutiliza sem criar outro
    const { service: dupService, prisma: dupPrisma } = buildHarness({
      existingRunningAnalysis: {
        id: 'an-running-existing',
        caseId: 'case-1',
        status: CaseAnalysisStatus.RUNNING,
        modelId: 'amazon.nova-lite-v1:0',
        createdAt: new Date(),
      },
    });

    const reused = await dupService.runAnalysis(
      {
        id: 'u-1',
        role: UserRole.MANAGER,
        organizationId: 'org-1',
        plan: 'GROWTH',
      },
      'case-1',
      { thesisKeys: ['TRAB_HORAS_EXTRAS'] },
    );

    expect(reused.id).toBe('an-running-existing');
    expect(reused.status).toBe(CaseAnalysisStatus.RUNNING);
    expect(dupPrisma.caseAnalysis.create).not.toHaveBeenCalled();
  });

  it('reviewFinding persiste conferência humana e registra CaseAuditLog(VERIFY_FINDING)', async () => {
    const { service, caseAccess } = buildHarness();

    const res = await service.reviewFinding(
      {
        id: 'u-1',
        role: UserRole.MANAGER,
        organizationId: 'org-1',
        plan: 'GROWTH',
      },
      'case-1',
      'an-1',
      'doc_1',
      { verified: true },
    );

    expect(res.review.verified).toBe(true);
    expect(res.review.reviewedByName).toBe('Dr. Sócio Revisor');
    expect(caseAccess.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        caseId: 'case-1',
        action: CaseAuditAction.VERIFY_FINDING,
        metadata: { findingId: 'doc_1', verified: true },
      }),
    );
  });
});
