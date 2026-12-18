import { describe, expect, it, vi } from 'vitest';
import { QuotaService } from '../billing/quota.service';
import { INFORMANT_EVIDENTIARY_WARNING } from './case-analysis.verifier';
import { LegalDemoSeederService } from './legal-demo-seeder.service';

describe('LegalDemoSeederService (Fase 4 — Processo Trabalhista Demo TRT-15)', () => {
  it('cria processo demo completo (2 PDFs, 2 audiências rotuladas, 1 CaseAnalysis verificada) e é idempotente na 2ª chamada', async () => {
    let createdCaseAnalysisData: Record<string, unknown> | null = null;
    const prisma = {
      legalCase: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ id: 'case-demo-1' }),
        create: vi.fn().mockResolvedValue({ id: 'case-demo-1' }),
      },
      caseDocument: {
        create: vi
          .fn()
          .mockResolvedValueOnce({
            id: 'doc-ini',
            docType: 'PETICAO_INICIAL',
            title: 'Petição Inicial',
            pageCount: 2,
            extractedText: '[[PAGE:1]] inicial',
          })
          .mockResolvedValueOnce({
            id: 'doc-con',
            docType: 'CONTESTACAO',
            title: 'Contestação',
            pageCount: 2,
            extractedText:
              '[[PAGE:1]] todos os horários trabalhados constam integralmente no ponto eletrônico sem exceções.\n[[PAGE:2]] sempre usufruiu de 1 hora integral de intervalo intrajornada em todos os dias do contrato e que exercia cargo de confiança nos termos do artigo 62, inciso II, da CLT, com autonomia plena de gestão e demissão.',
          }),
      },
      meeting: {
        create: vi
          .fn()
          .mockResolvedValueOnce({
            id: 'm-demo-1',
            title: 'Audiência 1',
            hearingLabel: 'Audiência Una — Depoimento Pessoal do Preposto',
          })
          .mockResolvedValueOnce({
            id: 'm-demo-2',
            title: 'Audiência 2',
            hearingLabel: 'Audiência Una — Oitiva de Testemunha e Informante',
          }),
      },
      caseAnalysis: {
        create: vi.fn().mockImplementation(({ data }) => {
          createdCaseAnalysisData = data as Record<string, unknown>;
          return Promise.resolve({ id: 'an-demo-1' });
        }),
      },
    };

    const seeder = new LegalDemoSeederService(prisma as never);

    // 1ª chamada: cria tudo
    const first = await seeder.seedDemoCaseForOrganization({
      organizationId: 'org-1',
      userId: 'u-1',
      reviewerName: 'Dra. Beatriz',
    });

    expect(first).toEqual({ caseId: 'case-demo-1', created: true });
    expect(prisma.caseDocument.create).toHaveBeenCalledTimes(2);
    expect(prisma.meeting.create).toHaveBeenCalledTimes(2);
    expect(prisma.caseAnalysis.create).toHaveBeenCalledTimes(1);

    const result = (
      createdCaseAnalysisData as unknown as {
        result: {
          documentContradictions: Array<{ isPotentialConfession: boolean }>;
          witnessContradictions: Array<{ evidentiaryWarning?: string }>;
          proceduralIncidents: Array<{ type: string }>;
        };
      }
    ).result;
    expect(
      result.documentContradictions.some((d) => d.isPotentialConfession),
    ).toBe(true);
    expect(result.witnessContradictions[0]?.evidentiaryWarning).toBe(
      INFORMANT_EVIDENTIARY_WARNING,
    );
    expect(result.proceduralIncidents.length).toBeGreaterThanOrEqual(2);

    // 2ª chamada: idempotente, retorna existente sem recriar
    const second = await seeder.seedDemoCaseForOrganization({
      organizationId: 'org-1',
      userId: 'u-1',
    });
    expect(second).toEqual({ caseId: 'case-demo-1', created: false });
    expect(prisma.legalCase.create).toHaveBeenCalledTimes(1);
  });

  it('QuotaService ignora reuniões isDemo=true na contabilização da franquia', async () => {
    const prisma = {
      organization: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'org-1',
          plan: 'TRIAL',
          subscriptionStatus: 'TRIALING',
          trialEndsAt: new Date(Date.now() + 7 * 86400 * 1000),
          stripeCustomerId: null,
          currentPeriodStart: null,
          currentPeriodEnd: null,
          cancelAtPeriodEnd: false,
          monthlyCostCapBrlCents: null,
          processingPaused: false,
          processingPausedReason: null,
          retentionDays: 90,
          recordingConsentPolicyAcceptedAt: null,
        }),
      },
      meeting: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      roleplaySession: { count: vi.fn().mockResolvedValue(0) },
      user: { count: vi.fn().mockResolvedValue(1) },
      organizationInvite: { count: vi.fn().mockResolvedValue(0) },
      usageLedger: { findMany: vi.fn().mockResolvedValue([]) },
    };

    const quota = new QuotaService(prisma as never);
    await quota.getOrganizationUsage('org-1');

    expect(prisma.meeting.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
          isDemo: false,
        }),
      }),
    );
  });
});
