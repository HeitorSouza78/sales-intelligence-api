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
    assertCanReadCase?: ReturnType<typeof vi.fn>;
    bedrockResponseJson?: Record<string, unknown>;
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
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'doc-1',
            docType: CaseDocumentType.CONTESTACAO,
            title: 'Contestação',
            pageCount: 1,
            extractedText:
              '[[PAGE:1]] Toda jornada era registrada em ponto biométrico.',
            structuredClaims: null,
          },
        ]),
      },
      caseAnalysis: {
        create: vi.fn().mockResolvedValue({ id: 'an-1' }),
        update: vi.fn().mockImplementation(({ data }) =>
          Promise.resolve({
            id: 'an-1',
            ...data,
          }),
        ),
        findFirst: vi.fn().mockResolvedValue({
          id: 'an-1',
          findingReviews: {},
        }),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          name: 'Dr. Sócio Revisor',
          email: 'socio@escritorio.com',
        }),
      },
    };

    const caseAccess = {
      assertCanReadCase:
        overrides?.assertCanReadCase ??
        vi.fn().mockResolvedValue({ legalCase: { id: 'case-1' } }),
      recordAudit: vi.fn().mockResolvedValue(undefined),
    };

    const caseDocuments = {
      searchCaseDocumentChunks: vi.fn().mockResolvedValue([]),
    };

    const config = {
      get: vi.fn().mockReturnValue(''),
    };

    const quotaService = {
      getOrganizationUsage: vi.fn().mockResolvedValue({
        plan: 'GROWTH',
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
      send: vi.fn().mockResolvedValue({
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

    const service = new CaseAnalysisService(
      prisma as never,
      caseAccess as never,
      caseDocuments as never,
      config as never,
      quotaService as never,
      usageLedger as never,
      bedrockClient as never,
    );

    return { service, prisma, caseAccess, usageLedger };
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
