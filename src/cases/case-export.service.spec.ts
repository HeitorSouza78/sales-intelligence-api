import { inflateRawSync } from 'node:zlib';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  CaseAuditAction,
  CasePartySide,
  CourtCode,
  LegalArea,
  MediaRetentionPolicy,
  UserRole,
} from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CaseExportService } from './case-export.service';

/**
 * Leitor leve de entradas ZIP (pure-Node via node:zlib) para inspecionar
 * word/document.xml e word/header*.xml diretamente no buffer .docx gerado.
 */
function readZipXmlEntries(zipBuf: Buffer): Record<string, string> {
  const entries: Record<string, string> = {};
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    // Local file header signature: 0x04034b50 (PK\x03\x04)
    if (zipBuf.readUInt32LE(offset) !== 0x04034b50) {
      break;
    }
    const compressionMethod = zipBuf.readUInt16LE(offset + 8);
    const compressedSize = zipBuf.readUInt32LE(offset + 18);
    const fileNameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const fileName = zipBuf
      .subarray(nameStart, nameStart + fileNameLen)
      .toString('utf8');
    const dataStart = nameStart + fileNameLen + extraLen;
    const dataEnd = dataStart + compressedSize;
    const rawData = zipBuf.subarray(dataStart, dataEnd);

    if (fileName.endsWith('.xml')) {
      const contentBuf =
        compressionMethod === 8 ? inflateRawSync(rawData) : rawData;
      entries[fileName] = contentBuf.toString('utf8');
    }
    offset = dataEnd;
  }
  return entries;
}

describe('CaseExportService (Fase 4 — Exportação Forense .docx)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function buildHarness(overrides?: {
    isSecretJustice?: boolean;
    assertCanReadCase?: ReturnType<typeof vi.fn>;
  }) {
    const prisma = {
      legalCase: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'case-1',
          organizationId: 'org-1',
          cnjNumber: '0010842-77.2026.5.15.0042',
          title: 'Maria Clara × Metalúrgica Paulista',
          area: LegalArea.TRABALHISTA,
          court: CourtCode.TRT_15,
          representingSide: CasePartySide.AUTOR,
          clientPartyName: 'Maria Clara',
          opposingPartyName: 'Metalúrgica Paulista',
          isSecretJustice: overrides?.isSecretJustice ?? true,
          mediaRetentionPolicy: MediaRetentionPolicy.DAYS_30,
          meetings: [
            {
              id: 'm-1',
              title: 'Audiência 1',
              hearingLabel: 'Depoimento Preposto',
              mediaType: 'AUDIO',
              status: 'COMPLETED',
              mediaPurgedAt: null,
              speakerLabels: {
                'Speaker 1': {
                  name: 'Carlos Eduardo',
                  role: 'PREPOSTO_REU',
                  evidentiaryWeight: 'CONFESSION_CAPABLE',
                },
                'Speaker 2': {
                  name: 'Ricardo Souza',
                  role: 'INFORMANTE',
                  evidentiaryWeight: 'REDUCED',
                },
              },
              transcriptSegments: [
                {
                  id: 'S003',
                  startSeconds: 24,
                  endSeconds: 36,
                  speaker: 'Speaker 1',
                  text: 'TEXTO EDITADO MANUALMENTE FASE 2: parávamos apenas 20 minutos.',
                  originalText: 'paravamos 20 minutos',
                  humanReviewed: true,
                  reviewedByName: 'Dra. Beatriz',
                },
              ],
              createdAt: new Date('2026-12-18T10:00:00Z'),
            },
          ],
        }),
      },
      caseAnalysis: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'an-1',
          findingReviews: {
            doc_1: {
              verified: true,
              reviewedByUserId: 'u-1',
              reviewedByName: 'Dra. Beatriz',
              reviewedAt: '2026-12-18T12:30:00.000Z',
            },
          },
          result: {
            executiveOverview: 'Resumo executivo.',
            documentContradictions: [
              {
                id: 'doc_1',
                contradictionType: 'POSSIVEL_CONFISSAO',
                isPotentialConfession: true,
                severity: 'ALTA',
                explanation: 'Preposto contradisse contestação.',
                videoQuote: {
                  anchored: true,
                  meetingId: 'm-1',
                  hearingLabel: 'Depoimento Preposto',
                  segmentIds: ['S003'],
                  startSeconds: 24,
                  endSeconds: 36,
                  verbatimQuote: 'paravamos 20 minutos',
                  speakerKey: 'Speaker 1',
                  speakerName: 'Carlos Eduardo',
                  speakerRole: 'PREPOSTO_REU',
                  evidentiaryWeight: 'CONFESSION_CAPABLE',
                },
                documentId: 'd-1',
                documentTitle: 'Contestação',
                docType: 'CONTESTACAO',
                documentPage: 2,
                documentExcerpt: '1 hora integral de intervalo',
                documentAnchored: true,
              },
            ],
            witnessContradictions: [
              {
                id: 'wit_1',
                topic: 'Intervalo de almoço pendente',
                severity: 'ALTA',
                explanation: 'Conflito entre depoentes.',
                evidentiaryWarning:
                  'Envolve depoimento de Informante (peso probatório reduzido) — recomenda-se reforço documental.',
                statementA: {
                  anchored: true,
                  meetingId: 'm-1',
                  hearingLabel: 'Depoimento Preposto',
                  segmentIds: ['S003'],
                  startSeconds: 24,
                  endSeconds: 36,
                  verbatimQuote: 'paravamos 20 minutos',
                  speakerKey: 'Speaker 1',
                  speakerName: 'Carlos Eduardo',
                  speakerRole: 'PREPOSTO_REU',
                  evidentiaryWeight: 'CONFESSION_CAPABLE',
                },
                statementB: {
                  anchored: true,
                  meetingId: 'm-1',
                  hearingLabel: 'Depoimento Preposto',
                  segmentIds: ['S004'],
                  startSeconds: 40,
                  endSeconds: 48,
                  verbatimQuote: 'sempre fazia uma hora cheia',
                  speakerKey: 'Speaker 2',
                  speakerName: 'Ricardo Souza',
                  speakerRole: 'INFORMANTE',
                  evidentiaryWeight: 'REDUCED',
                },
              },
            ],
            thesisMatrix: [],
            proceduralIncidents: [],
            stats: {
              meetingsAnalyzed: 1,
              documentsAnalyzed: 1,
              totalAnchoredFindings: 2,
              potentialConfessionsCount: 1,
              witnessContradictionsCount: 1,
              proceduralIncidentsCount: 0,
              discardedUnanchoredCount: 0,
            },
          },
        }),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          name: 'Dr. Sócio Exportador',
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

    const service = new CaseExportService(prisma as never, caseAccess as never);
    return { service, caseAccess };
  }

  it('gera .docx válido com CNJ, SEGREDO DE JUSTIÇA no cabeçalho, marca nominal no rodapé, justificativa, recuo 4cm (2268), transcrição literal + nota de edição manual Fase 2 e audita EXPORT_DOCX', async () => {
    const { service, caseAccess } = buildHarness({ isSecretJustice: true });

    const { buffer, fileName } = await service.exportCaseDocx(
      {
        id: 'u-1',
        role: UserRole.MANAGER,
        organizationId: 'org-1',
        plan: 'GROWTH',
      },
      'case-1',
      {
        includeFullTranscript: true,
        exportJustification: 'Elaboração de Razões Finais — prazo fatal',
      },
    );

    expect(fileName).toBe('caderno-prova-0010842-77.2026.5.15.0042.docx');
    expect(buffer.length).toBeGreaterThan(2000);
    // Assinatura ZIP PK\x03\x04
    expect(buffer.subarray(0, 4).toString('hex')).toBe('504b0304');

    const xmlEntries = readZipXmlEntries(buffer);
    const docXml = xmlEntries['word/document.xml'] ?? '';
    const allHeadersXml = Object.entries(xmlEntries)
      .filter(([name]) => name.startsWith('word/header'))
      .map(([, xml]) => xml)
      .join('\n');
    const allFootersXml = Object.entries(xmlEntries)
      .filter(([name]) => name.startsWith('word/footer'))
      .map(([, xml]) => xml)
      .join('\n');

    expect(allHeadersXml).toContain('0010842-77.2026.5.15.0042');
    expect(allHeadersXml).toContain('SEGREDO DE JUSTIÇA');

    // Fase 6C: Marca nominal no rodapé de Segredo de Justiça
    expect(allFootersXml).toContain('CONFIDENCIAL');
    expect(allFootersXml).toContain('SEGREDO DE JUSTIÇA');
    expect(allFootersXml).toContain('Exportado por Dr. Sócio Exportador (socio@escritorio.com)');

    // Fase 6C: Justificativa e bloco literal do segmento + nota de edição manual
    expect(docXml).toContain('Elaboração de Razões Finais — prazo fatal');
    expect(docXml).toContain('Transcrição literal do segmento [S003]');
    expect(docXml).toContain('Texto editado manualmente durante conferência humana');
    expect(docXml).not.toContain('158-A');

    expect(docXml).toContain('0010842-77.2026.5.15.0042');
    expect(docXml).toContain('2268'); // recuo 4cm em twips
    expect(docXml).toContain('TEXTO EDITADO MANUALMENTE FASE 2');
    expect(docXml).toContain('[CONFERIDA NO ÁUDIO POR DRA. BEATRIZ');
    expect(docXml).toContain(
      '[PENDENTE DE CONFERÊNCIA NO ÁUDIO — REVISAR ANTES DE PROTOCOLAR]',
    );

    expect(caseAccess.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        caseId: 'case-1',
        action: CaseAuditAction.EXPORT_DOCX,
        metadata: expect.objectContaining({
          verifiedCount: 1,
          unverifiedCount: 1,
          totalExportedFindings: 2,
          includeFullTranscript: true,
          isSecretJustice: true,
          exportJustification: 'Elaboração de Razões Finais — prazo fatal',
        }),
      }),
    );
  });

  it('Fase 6C: bloqueia 400 BadRequestException quando isSecretJustice === true sem exportJustification (>= 8 chars)', async () => {
    const { service } = buildHarness({ isSecretJustice: true });

    await expect(
      service.exportCaseDocx(
        {
          id: 'u-1',
          role: UserRole.MANAGER,
          organizationId: 'org-1',
          plan: 'GROWTH',
        },
        'case-1',
        {},
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.exportCaseDocx(
        {
          id: 'u-1',
          role: UserRole.MANAGER,
          organizationId: 'org-1',
          plan: 'GROWTH',
        },
        'case-1',
        { exportJustification: 'curta' },
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('respeita onlyVerifiedFindings=true omitindo achados pendentes de conferência', async () => {
    const { service } = buildHarness({ isSecretJustice: false });

    const { buffer } = await service.exportCaseDocx(
      {
        id: 'u-1',
        role: UserRole.MANAGER,
        organizationId: 'org-1',
        plan: 'GROWTH',
      },
      'case-1',
      { onlyVerifiedFindings: true },
    );

    const xmlEntries = readZipXmlEntries(buffer);
    const docXml = xmlEntries['word/document.xml'] ?? '';

    expect(docXml).toContain('[CONFERIDA NO ÁUDIO POR DRA. BEATRIZ');
    expect(docXml).not.toContain('Intervalo de almoço pendente');
    expect(docXml).not.toContain('[PENDENTE DE CONFERÊNCIA NO ÁUDIO');
  });

  it('bloqueia 403 para não-membro em processo com Segredo de Justiça', async () => {
    const { service } = buildHarness({
      assertCanReadCase: vi
        .fn()
        .mockRejectedValue(new ForbiddenException('Sigilo')),
    });

    await expect(
      service.exportCaseDocx(
        {
          id: 'u-outsider',
          role: UserRole.SELLER,
          organizationId: 'org-1',
          plan: 'GROWTH',
        },
        'case-1',
        {},
      ),
    ).rejects.toThrow(ForbiddenException);
  });
});
