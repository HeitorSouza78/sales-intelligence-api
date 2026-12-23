import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { CaseAuditAction, UserRole } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MeetingsService } from './meetings.service';

function createServiceHarness(overrides?: {
  meeting?: Record<string, unknown> | null;
  assertCanReadCase?: ReturnType<typeof vi.fn>;
  chunks?: Array<{ id: string; content: string }>;
}) {
  const prisma = {
    meeting: {
      findFirst: vi.fn().mockResolvedValue(
        overrides?.meeting === undefined
          ? {
              id: 'm-1',
              organizationId: 'org-1',
              userId: 'u-owner',
              caseId: 'case-1',
              legalCase: { area: 'TRABALHISTA' },
              speakerLabels: null,
              citationReviews: null,
              transcriptSegments: [
                {
                  id: 'S001',
                  startSeconds: 0,
                  endSeconds: 6,
                  speaker: 'Speaker 0',
                  text: 'Vamos iniciar o depoimento pessoal do preposto da reclamada.',
                },
                {
                  id: 'S002',
                  startSeconds: 7,
                  endSeconds: 14,
                  speaker: 'Speaker 1',
                  text: 'O reclamante fazia horas extras todas as semanas sem registro no ponto.',
                },
              ],
            }
          : overrides.meeting,
      ),
      update: vi.fn().mockResolvedValue({ id: 'm-1' }),
    },
    meetingTranscriptChunk: {
      findMany: vi.fn().mockResolvedValue(overrides?.chunks ?? []),
      update: vi.fn().mockResolvedValue({ id: 'chunk-1' }),
    },
    user: {
      findUnique: vi.fn().mockResolvedValue({
        name: 'Dra. Marina Advogada',
        email: 'marina@escritorio.com',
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
  };

  const config = {
    get: vi.fn().mockReturnValue(''),
    getOrThrow: vi.fn((key: string) =>
      key === 'AWS_REGION' ? 'us-east-2' : 'test-bucket',
    ),
  };

  const service = new MeetingsService(
    prisma as never,
    {} as never, // meetingsGateway
    config as never,
    undefined, // webhooksService
    undefined, // bedrockClient
    undefined, // webhookOutboxWorker
    undefined, // quotaService
    undefined, // usageLedgerService
    undefined, // actionsService
    undefined, // semanticMemory
    caseAccess as never,
    undefined, // mediaRetentionWorker
  );

  return { service, prisma, caseAccess };
}

describe('Fase 2 — Rotulação de Depoentes, Edição Inline & Conferência Humana', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('updateSpeakers deriva evidentiaryWeight no servidor (PREPOSTO_REU -> CONFESSION_CAPABLE, INFORMANTE -> REDUCED), sincroniza chunks e audita LABEL_SPEAKERS', async () => {
    const { service, prisma, caseAccess } = createServiceHarness({
      chunks: [
        {
          id: 'chunk-1',
          content: '[00:07] [Speaker 1]: O reclamante fazia horas extras.',
        },
      ],
    });

    const res = await service.updateSpeakers(
      'm-1',
      {
        id: 'u-1',
        role: UserRole.MANAGER,
        organizationId: 'org-1',
        plan: 'GROWTH',
      },
      {
        speakers: {
          'Speaker 0': { name: 'Dr. Carlos', role: 'JUIZ' },
          'Speaker 1': { name: 'João Silva', role: 'PREPOSTO_REU' },
          'Speaker 2': { name: 'Maria Amiga', role: 'INFORMANTE' },
        },
      },
    );

    expect(res.speakerLabels?.['Speaker 0'].evidentiaryWeight).toBe('NEUTRAL');
    expect(res.speakerLabels?.['Speaker 1'].evidentiaryWeight).toBe(
      'CONFESSION_CAPABLE',
    );
    expect(res.speakerLabels?.['Speaker 2'].evidentiaryWeight).toBe('REDUCED');

    expect(prisma.meetingTranscriptChunk.update).toHaveBeenCalledWith({
      where: { id: 'chunk-1' },
      data: {
        content:
          '[00:07] [Preposto da Reclamada - João Silva (Sujeito a Confissão)]: O reclamante fazia horas extras.',
      },
    });

    expect(caseAccess.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        caseId: 'case-1',
        action: CaseAuditAction.LABEL_SPEAKERS,
        metadata: { labeledCount: 3 },
      }),
    );
  });

  it('updateSpeakers bloqueia 403 para não-membro em processo com Segredo de Justiça', async () => {
    const { service } = createServiceHarness({
      assertCanReadCase: vi
        .fn()
        .mockRejectedValue(
          new ForbiddenException('Processo em Segredo de Justiça.'),
        ),
    });

    await expect(
      service.updateSpeakers(
        'm-1',
        {
          id: 'u-outsider',
          role: UserRole.SELLER,
          organizationId: 'org-1',
          plan: 'GROWTH',
        },
        {
          speakers: {
            'Speaker 0': { role: 'JUIZ' },
          },
        },
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('updateTranscriptSegment preserva originalText na 1ª e 2ª edição, reseta humanReviewed sem markReviewed, restaura original e não vaza fala no audit log', async () => {
    const initialSegments = [
      {
        id: 'S001',
        startSeconds: 0,
        endSeconds: 6,
        speaker: 'Speaker 1',
        text: 'Texto bruto original da IA',
        humanReviewed: true,
        reviewedByUserId: 'u-old',
        reviewedByName: 'Sócio Anterior',
        reviewedAt: '2026-12-18T10:00:00.000Z',
      },
    ];
    const { service, prisma, caseAccess } = createServiceHarness({
      meeting: {
        id: 'm-1',
        organizationId: 'org-1',
        userId: 'u-1',
        caseId: 'case-1',
        legalCase: { area: 'TRABALHISTA' },
        speakerLabels: null,
        citationReviews: null,
        transcriptSegments: initialSegments,
      },
    });

    const actor = {
      id: 'u-1',
      role: UserRole.MANAGER,
      organizationId: 'org-1',
      plan: 'GROWTH' as const,
    };

    // 1ª edição sem markReviewed -> preserva originalText e reseta humanReviewed
    const edit1 = await service.updateTranscriptSegment('m-1', 'S001', actor, {
      text: 'Texto corrigido versão 1',
    });

    expect(edit1.segment.originalText).toBe('Texto bruto original da IA');
    expect(edit1.segment.text).toBe('Texto corrigido versão 1');
    expect(edit1.segment.humanReviewed).toBeUndefined();
    expect(edit1.transcriptEditsCount).toBe(1);
    expect(edit1.humanReviewedSegmentsCount).toBe(0);

    // Verifica que o audit log NÃO contém o texto da fala
    const auditCall1 = caseAccess.recordAudit.mock.calls[0]?.[0];
    expect(auditCall1.action).toBe(CaseAuditAction.EDIT_TRANSCRIPT);
    expect(JSON.stringify(auditCall1)).not.toContain('Texto corrigido');
    expect(JSON.stringify(auditCall1)).not.toContain('Texto bruto');

    // 2ª edição + markReviewed: true -> mantém originalText da 1ª edição intacto
    prisma.meeting.findFirst.mockResolvedValueOnce({
      id: 'm-1',
      organizationId: 'org-1',
      userId: 'u-1',
      caseId: 'case-1',
      legalCase: { area: 'TRABALHISTA' },
      speakerLabels: null,
      citationReviews: null,
      transcriptSegments: [edit1.segment],
    });

    const edit2 = await service.updateTranscriptSegment('m-1', 'S001', actor, {
      text: 'Texto corrigido versão 2 final',
      markReviewed: true,
    });

    expect(edit2.segment.originalText).toBe('Texto bruto original da IA');
    expect(edit2.segment.text).toBe('Texto corrigido versão 2 final');
    expect(edit2.segment.humanReviewed).toBe(true);
    expect(edit2.segment.reviewedByName).toBe('Dra. Marina Advogada');
    expect(edit2.transcriptEditsCount).toBe(1);
    expect(edit2.humanReviewedSegmentsCount).toBe(1);

    // Restauração do original
    prisma.meeting.findFirst.mockResolvedValueOnce({
      id: 'm-1',
      organizationId: 'org-1',
      userId: 'u-1',
      caseId: 'case-1',
      legalCase: { area: 'TRABALHISTA' },
      speakerLabels: null,
      citationReviews: null,
      transcriptSegments: [edit2.segment],
    });

    const restored = await service.updateTranscriptSegment(
      'm-1',
      'S001',
      actor,
      { restoreOriginal: true },
    );

    expect(restored.segment.text).toBe('Texto bruto original da IA');
    expect(restored.segment.originalText).toBeUndefined();
    expect(restored.transcriptEditsCount).toBe(0);
    expect(restored.humanReviewedSegmentsCount).toBe(0);
  });

  it('updateTranscriptSegment retorna 404 para segmentId inexistente', async () => {
    const { service } = createServiceHarness();
    await expect(
      service.updateTranscriptSegment(
        'm-1',
        'S999',
        {
          id: 'u-1',
          role: UserRole.MANAGER,
          organizationId: 'org-1',
          plan: 'GROWTH',
        },
        { markReviewed: true },
      ),
    ).rejects.toThrow(NotFoundException);
  });

  it('reviewCitation grava conferência humana com usuário/data, audita VERIFY_SEGMENT e respeita ACL', async () => {
    const { service, caseAccess } = createServiceHarness();

    const res = await service.reviewCitation(
      'm-1',
      {
        id: 'u-1',
        role: UserRole.MANAGER,
        organizationId: 'org-1',
        plan: 'GROWTH',
      },
      { citationKey: 'promise:0', verified: true },
    );

    expect(res.review.verified).toBe(true);
    expect(res.review.reviewedByUserId).toBe('u-1');
    expect(res.review.reviewedByName).toBe('Dra. Marina Advogada');
    expect(res.review.reviewedAt).toBeTruthy();
    expect(caseAccess.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        caseId: 'case-1',
        action: CaseAuditAction.VERIFY_SEGMENT,
        metadata: { citationKey: 'promise:0', verified: true },
      }),
    );
  });
});
