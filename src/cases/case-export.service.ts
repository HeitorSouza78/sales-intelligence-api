import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CaseAnalysisStatus,
  CaseAuditAction,
  LegalArea,
  MediaRetentionPolicy,
} from '@prisma/client';
import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  Header,
  HeadingLevel,
  Packer,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import type { Request } from 'express';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CaseAccessService } from './case-access.service.js';
import type { FindingReviewsMap } from './case-analysis.service.js';
import type {
  VerifiedCaseAnalysisResult,
  VerifiedVideoQuote,
} from './case-analysis.verifier.js';
import type { ExportCaseDocxDto } from './dto/case-export.dto.js';
import {
  parseSpeakerLabels,
  SPEAKER_ROLE_TAXONOMY,
  type SpeakerLegalRole,
} from './speaker-roles.constants.js';
import { normalizeTranscriptSegments } from './speaker-samples.util.js';

const FONT_FAMILY = 'Calibri';
const COLOR_TEXT = '111827';
const COLOR_MUTED = '4B5563';
const COLOR_BORDER = 'D1D5DB';
const COLOR_SECRET = '991B1B';
const COLOR_AMBER = '92400E';
const COLOR_GREEN = '166534';
const COLOR_ACCENT = '1E3A8A';

// 4 cm em twips (1 cm ≈ 567 twips -> 4 cm = 2268 twips)
const FORENSIC_QUOTE_INDENT_TWIPS = 2268;
// A4 em twips: 21cm x 29.7cm
const A4_WIDTH_TWIPS = 11906;
const A4_HEIGHT_TWIPS = 16838;
// Margens ABNT: 3cm sup/esq (1701), 2cm inf/dir (1134)
const MARGIN_3CM = 1701;
const MARGIN_2CM = 1134;

const RETENTION_PT: Record<MediaRetentionPolicy, string> = {
  IMMEDIATE_AFTER_TRANSCRIPT: 'Apagar mídia logo após transcrever',
  HOURS_24: '24 horas',
  DAYS_7: '7 dias',
  DAYS_30: '30 dias',
  DAYS_90: '90 dias',
};

function formatDateTimePtBr(date: Date | string): string {
  const d = typeof date === 'string' ? new Date(date) : date;
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatMmSs(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function sanitizeFileSlug(input: string): string {
  return (
    input
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 64) || 'processo'
  );
}

function formatRoleLabel(
  role: SpeakerLegalRole | undefined,
  area: LegalArea,
): string {
  if (!role) return 'Participante não rotulado';
  const meta = SPEAKER_ROLE_TAXONOMY[role];
  return area === LegalArea.CIVEL ? meta.labelCivel : meta.labelTrabalhista;
}

function formatQuoteSource(
  q: {
    speakerKey: string;
    speakerName?: string;
    speakerRole?: SpeakerLegalRole;
    hearingLabel: string;
    startSeconds: number;
    endSeconds: number;
  },
  area: LegalArea,
): string {
  const roleLabel = formatRoleLabel(q.speakerRole, area);
  const who = q.speakerName ? `${q.speakerName} (${roleLabel})` : roleLabel;
  return `${who} · ${q.hearingLabel} · Minutagem [${formatMmSs(q.startSeconds)} – ${formatMmSs(q.endSeconds)}]`;
}

function makeHumanStatusParagraph(
  findingId: string,
  reviews: FindingReviewsMap,
): Paragraph {
  const rev = reviews[findingId];
  if (rev?.verified) {
    const dt = formatDateTimePtBr(rev.reviewedAt);
    return new Paragraph({
      spacing: { before: 40, after: 140 },
      children: [
        new TextRun({
          text: `[CONFERIDA NO ÁUDIO POR ${rev.reviewedByName.toUpperCase()} EM ${dt}]`,
          bold: true,
          size: 18,
          color: COLOR_GREEN,
          font: FONT_FAMILY,
        }),
      ],
    });
  }
  return new Paragraph({
    spacing: { before: 40, after: 140 },
    children: [
      new TextRun({
        text: '[PENDENTE DE CONFERÊNCIA NO ÁUDIO — REVISAR ANTES DE PROTOCOLAR]',
        bold: true,
        size: 18,
        color: COLOR_AMBER,
        font: FONT_FAMILY,
      }),
    ],
  });
}

interface ForensicLiteralContext {
  segmentIds: string[];
  actualText: string;
  wasManuallyEdited: boolean;
}

function makeForensicQuoteBlock(
  verbatimQuote: string,
  sourceLine: string,
  literalContext?: ForensicLiteralContext | null,
): Paragraph[] {
  const paragraphs: Paragraph[] = [
    new Paragraph({
      indent: { left: FORENSIC_QUOTE_INDENT_TWIPS },
      spacing: { before: 60, after: 40, line: 240 },
      border: {
        left: {
          color: COLOR_BORDER,
          space: 8,
          style: BorderStyle.SINGLE,
          size: 12,
        },
      },
      children: [
        new TextRun({
          text: `"${verbatimQuote}"`,
          italics: true,
          size: 20, // 10pt
          color: COLOR_TEXT,
          font: FONT_FAMILY,
        }),
      ],
    }),
    new Paragraph({
      indent: { left: FORENSIC_QUOTE_INDENT_TWIPS },
      spacing: { before: 0, after: literalContext ? 40 : 60 },
      children: [
        new TextRun({
          text: `Fonte: ${sourceLine}`,
          size: 18, // 9pt
          color: COLOR_MUTED,
          font: FONT_FAMILY,
        }),
      ],
    }),
  ];

  if (literalContext && literalContext.actualText.trim()) {
    const idsLabel =
      literalContext.segmentIds.length > 0
        ? literalContext.segmentIds.join(', ')
        : 'segmento';
    paragraphs.push(
      new Paragraph({
        indent: { left: FORENSIC_QUOTE_INDENT_TWIPS },
        spacing: { before: 20, after: literalContext.wasManuallyEdited ? 20 : 60 },
        shading: { type: ShadingType.CLEAR, fill: 'F9FAFB' },
        children: [
          new TextRun({
            text: `Transcrição literal do segmento [${idsLabel}]: `,
            bold: true,
            size: 18,
            color: COLOR_TEXT,
            font: FONT_FAMILY,
          }),
          new TextRun({
            text: literalContext.actualText.trim(),
            size: 18,
            color: COLOR_MUTED,
            font: FONT_FAMILY,
          }),
        ],
      }),
    );

    if (literalContext.wasManuallyEdited) {
      paragraphs.push(
        new Paragraph({
          indent: { left: FORENSIC_QUOTE_INDENT_TWIPS },
          spacing: { before: 0, after: 60 },
          children: [
            new TextRun({
              text: '[Texto editado manualmente durante conferência humana; transcrição bruta original da IA preservada no histórico da plataforma]',
              italics: true,
              size: 17,
              color: COLOR_AMBER,
              font: FONT_FAMILY,
            }),
          ],
        }),
      );
    }
  }

  return paragraphs;
}

function makeKeyValueRow(label: string, value: string): TableRow {
  return new TableRow({
    children: [
      new TableCell({
        width: { size: 32, type: WidthType.PERCENTAGE },
        shading: { type: ShadingType.CLEAR, fill: 'F3F4F6' },
        margins: { top: 80, bottom: 80, left: 120, right: 120 },
        children: [
          new Paragraph({
            children: [
              new TextRun({
                text: label,
                bold: true,
                size: 20,
                color: COLOR_TEXT,
                font: FONT_FAMILY,
              }),
            ],
          }),
        ],
      }),
      new TableCell({
        width: { size: 68, type: WidthType.PERCENTAGE },
        margins: { top: 80, bottom: 80, left: 120, right: 120 },
        children: [
          new Paragraph({
            children: [
              new TextRun({
                text: value,
                size: 20,
                color: COLOR_TEXT,
                font: FONT_FAMILY,
              }),
            ],
          }),
        ],
      }),
    ],
  });
}

@Injectable()
export class CaseExportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly caseAccess: CaseAccessService,
  ) {}

  async exportCaseDocx(
    actor: AuthenticatedUser,
    caseId: string,
    dto: ExportCaseDocxDto,
    req?: Request,
  ): Promise<{ buffer: Buffer; fileName: string }> {
    await this.caseAccess.assertCanReadCase(actor, caseId);

    const legalCase = await this.prisma.legalCase.findFirst({
      where: { id: caseId, organizationId: actor.organizationId },
      include: {
        meetings: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            title: true,
            hearingLabel: true,
            mediaType: true,
            status: true,
            mediaPurgedAt: true,
            transcriptSegments: true,
            speakerLabels: true,
            createdAt: true,
          },
        },
      },
    });

    if (!legalCase) {
      throw new NotFoundException('Processo não encontrado.');
    }

    const exportJustification = dto.exportJustification?.trim() || '';
    if (legalCase.isSecretJustice && exportJustification.length < 8) {
      throw new BadRequestException(
        'Processos sob Segredo de Justiça exigem justificativa de exportação com no mínimo 8 caracteres.',
      );
    }

    const analysis = dto.analysisId
      ? await this.prisma.caseAnalysis.findFirst({
          where: {
            id: dto.analysisId,
            caseId,
            organizationId: actor.organizationId,
          },
        })
      : await this.prisma.caseAnalysis.findFirst({
          where: {
            caseId,
            organizationId: actor.organizationId,
            status: CaseAnalysisStatus.COMPLETED,
          },
          orderBy: { createdAt: 'desc' },
        });

    const userRecord = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { name: true, email: true },
    });
    const generatorName =
      userRecord?.name?.trim() || userRecord?.email || 'Advogado';
    const generatorEmail = userRecord?.email?.trim() || '';
    const generatedAtStr = formatDateTimePtBr(new Date());

    const onlyVerified = dto.onlyVerifiedFindings === true;
    const includeDocContradictions = dto.includeDocumentContradictions ?? true;
    const includeWitContradictions = dto.includeWitnessContradictions ?? true;
    const includeThesisMatrix = dto.includeThesisMatrix ?? true;
    const includeIncidents = dto.includeIncidents ?? true;
    const includeFullTranscript = dto.includeFullTranscript ?? false;
    const onlyReviewedSegments = dto.onlyReviewedSegments ?? false;

    const result = (analysis?.result ??
      null) as VerifiedCaseAnalysisResult | null;
    const reviews: FindingReviewsMap =
      analysis?.findingReviews &&
      typeof analysis.findingReviews === 'object' &&
      !Array.isArray(analysis.findingReviews)
        ? (analysis.findingReviews as unknown as FindingReviewsMap)
        : {};

    const isFindingIncluded = (findingId: string): boolean => {
      if (!onlyVerified) return true;
      return reviews[findingId]?.verified === true;
    };

    // Seleciona achados incluídos e contabiliza conferidos vs pendentes
    const docItems =
      result && includeDocContradictions
        ? [...result.documentContradictions]
            .filter((d) => isFindingIncluded(d.id))
            .sort((a, b) => {
              if (a.isPotentialConfession !== b.isPotentialConfession) {
                return a.isPotentialConfession ? -1 : 1;
              }
              return 0;
            })
        : [];

    const witItems =
      result && includeWitContradictions
        ? result.witnessContradictions.filter((w) => isFindingIncluded(w.id))
        : [];

    const matrixItems =
      result && includeThesisMatrix
        ? result.thesisMatrix.map((t) => ({
            ...t,
            criteria: t.criteria.filter(
              (c) => !onlyVerified || reviews[c.id]?.verified === true,
            ),
          }))
        : [];

    const incidentItems =
      result && includeIncidents
        ? result.proceduralIncidents.filter((inc) => isFindingIncluded(inc.id))
        : [];

    const exportedFindingIds: string[] = [
      ...docItems.map((d) => d.id),
      ...witItems.map((w) => w.id),
      ...matrixItems.flatMap((t) =>
        t.criteria.filter((c) => c.evidences.length > 0).map((c) => c.id),
      ),
      ...incidentItems.map((inc) => inc.id),
    ];

    const verifiedCount = exportedFindingIds.filter(
      (id) => reviews[id]?.verified === true,
    ).length;
    const totalExportedFindings = exportedFindingIds.length;
    const unverifiedCount = Math.max(0, totalExportedFindings - verifiedCount);

    // Mapeia texto atual e flag de edição manual dos segmentos por meetingId:segmentId (Fase 2)
    const liveSegmentMap = new Map<
      string,
      { text: string; wasManuallyEdited: boolean }
    >();
    for (const m of legalCase.meetings) {
      const segs = normalizeTranscriptSegments(m.transcriptSegments) ?? [];
      for (const s of segs) {
        liveSegmentMap.set(`${m.id}:${s.id}`, {
          text: s.text,
          wasManuallyEdited: Boolean(
            s.originalText && s.originalText.trim() !== s.text.trim(),
          ),
        });
      }
    }

    const resolveCurrentQuoteText = (q: VerifiedVideoQuote): string => {
      if (q.segmentIds.length === 1) {
        const live = liveSegmentMap.get(`${q.meetingId}:${q.segmentIds[0]}`);
        if (live) return live.text;
      }
      return q.verbatimQuote;
    };

    const resolveLiteralContext = (
      meetingId: string,
      segmentIds: string[],
      fallbackActualText?: string,
      fallbackOriginalAiText?: string,
    ): ForensicLiteralContext | null => {
      const resolvedTexts: string[] = [];
      let wasManuallyEdited = Boolean(
        fallbackOriginalAiText &&
          fallbackActualText &&
          fallbackOriginalAiText.trim() !== fallbackActualText.trim(),
      );

      for (const sid of segmentIds) {
        const live = liveSegmentMap.get(`${meetingId}:${sid}`);
        if (live) {
          resolvedTexts.push(live.text);
          if (live.wasManuallyEdited) {
            wasManuallyEdited = true;
          }
        }
      }

      const actualText =
        resolvedTexts.length > 0
          ? resolvedTexts.join(' ')
          : (fallbackActualText?.trim() ?? '');

      if (!actualText) return null;
      return {
        segmentIds,
        actualText,
        wasManuallyEdited,
      };
    };

    const partyLabel =
      legalCase.area === LegalArea.TRABALHISTA
        ? legalCase.representingSide === 'AUTOR'
          ? 'Reclamante'
          : 'Reclamada'
        : legalCase.representingSide === 'AUTOR'
          ? 'Autor'
          : 'Réu';

    const children: Array<Paragraph | Table> = [];

    // Título Principal
    children.push(
      new Paragraph({
        heading: HeadingLevel.TITLE,
        spacing: { after: 120 },
        children: [
          new TextRun({
            text: 'CADERNO DE PROVA ORAL',
            bold: true,
            size: 32,
            color: COLOR_TEXT,
            font: FONT_FAMILY,
          }),
        ],
      }),
      new Paragraph({
        spacing: { after: 200 },
        children: [
          new TextRun({
            text: `${legalCase.title}${legalCase.cnjNumber ? ` · CNJ ${legalCase.cnjNumber}` : ''}`,
            size: 22,
            color: COLOR_MUTED,
            font: FONT_FAMILY,
          }),
        ],
      }),
    );

    // BLOCO 1 — Identificação do Processo & Quadro de Conferência Humana
    children.push(
      new Paragraph({
        heading: HeadingLevel.HEADING_1,
        spacing: { before: 120, after: 120 },
        children: [
          new TextRun({
            text: '1. Identificação do Processo e Supervisão Humana',
            bold: true,
            size: 26,
            color: COLOR_ACCENT,
            font: FONT_FAMILY,
          }),
        ],
      }),
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        borders: {
          top: { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER },
          bottom: { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER },
          left: { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER },
          right: { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER },
          insideHorizontal: {
            style: BorderStyle.SINGLE,
            size: 4,
            color: COLOR_BORDER,
          },
          insideVertical: {
            style: BorderStyle.SINGLE,
            size: 4,
            color: COLOR_BORDER,
          },
        },
        rows: [
          makeKeyValueRow(
            'Número do Processo (CNJ)',
            legalCase.cnjNumber || 'Não informado (Pré-processual)',
          ),
          makeKeyValueRow('Título / Referência', legalCase.title),
          makeKeyValueRow(
            'Área / Tribunal',
            `${legalCase.area === LegalArea.TRABALHISTA ? 'Trabalhista' : legalCase.area === LegalArea.CIVEL ? 'Cível' : 'Outro'} · ${legalCase.court.replace('_', '-')}`,
          ),
          makeKeyValueRow('Polo Representado', partyLabel),
          makeKeyValueRow(
            'Partes',
            `${legalCase.clientPartyName || 'Cliente'} × ${legalCase.opposingPartyName || 'Parte contrária'}`,
          ),
          makeKeyValueRow(
            'Regime de Sigilo',
            legalCase.isSecretJustice
              ? 'SEGREDO DE JUSTIÇA — USO RESTRITO'
              : 'Público / Acesso Interno do Escritório',
          ),
          makeKeyValueRow(
            'Natureza da Análise',
            'Análise automatizada de apoio — não é exaustiva e não substitui a audição integral pelo advogado.',
          ),
          makeKeyValueRow(
            'Política de Retenção de Mídia',
            RETENTION_PT[legalCase.mediaRetentionPolicy],
          ),
          ...(exportJustification
            ? [
                makeKeyValueRow(
                  'Justificativa da Exportação',
                  exportJustification,
                ),
              ]
            : []),
        ],
      }),
    );

    // Caixa de Aviso de Supervisão Humana
    children.push(
      new Paragraph({
        spacing: { before: 180, after: 180 },
        shading: {
          type: ShadingType.CLEAR,
          fill: unverifiedCount > 0 ? 'FEF3C7' : 'DCFCE7',
        },
        border: {
          left: {
            style: BorderStyle.SINGLE,
            size: 18,
            color: unverifiedCount > 0 ? COLOR_AMBER : COLOR_GREEN,
            space: 8,
          },
        },
        children: [
          new TextRun({
            text: 'AVISO DE SUPERVISÃO HUMANA (OAB / CPC): ',
            bold: true,
            size: 20,
            color: unverifiedCount > 0 ? COLOR_AMBER : COLOR_GREEN,
            font: FONT_FAMILY,
          }),
          new TextRun({
            text: `${verifiedCount} de ${totalExportedFindings} achado(s) conferido(s) manualmente no áudio; ${unverifiedCount} pendente(s) de conferência. `,
            bold: true,
            size: 20,
            color: COLOR_TEXT,
            font: FONT_FAMILY,
          }),
          new TextRun({
            text:
              unverifiedCount > 0
                ? 'Citações sinalizadas como pendentes devem ser ouvidas e conferidas na gravação original pelo advogado responsável antes do protocolo em juízo.'
                : 'Todos os achados exportados neste caderno possuem conferência humana registrada na plataforma.',
            size: 20,
            color: COLOR_TEXT,
            font: FONT_FAMILY,
          }),
        ],
      }),
    );

    // BLOCO 2 — Audiências & Depoentes Identificados
    children.push(
      new Paragraph({
        heading: HeadingLevel.HEADING_1,
        spacing: { before: 160, after: 120 },
        children: [
          new TextRun({
            text: '2. Audiências e Depoentes Identificados',
            bold: true,
            size: 26,
            color: COLOR_ACCENT,
            font: FONT_FAMILY,
          }),
        ],
      }),
    );

    const speakerRows: TableRow[] = [
      new TableRow({
        tableHeader: true,
        children: ['Audiência / Arquivo', 'Depoente', 'Papel Jurídico', 'Peso Probatório'].map(
          (headerText) =>
            new TableCell({
              shading: { type: ShadingType.CLEAR, fill: '111827' },
              margins: { top: 80, bottom: 80, left: 100, right: 100 },
              children: [
                new Paragraph({
                  children: [
                    new TextRun({
                      text: headerText,
                      bold: true,
                      size: 19,
                      color: 'FFFFFF',
                      font: FONT_FAMILY,
                    }),
                  ],
                }),
              ],
            }),
        ),
      }),
    ];

    for (const m of legalCase.meetings) {
      const hearingName = m.hearingLabel?.trim() || m.title;
      const labels = parseSpeakerLabels(m.speakerLabels);
      if (!labels || Object.keys(labels).length === 0) {
        speakerRows.push(
          new TableRow({
            children: [
              hearingName,
              'Não rotulado',
              '—',
              m.mediaPurgedAt ? 'Mídia expurgada' : 'Ativo',
            ].map(
              (cellText) =>
                new TableCell({
                  margins: { top: 60, bottom: 60, left: 100, right: 100 },
                  children: [
                    new Paragraph({
                      children: [
                        new TextRun({
                          text: cellText,
                          size: 19,
                          color: COLOR_TEXT,
                          font: FONT_FAMILY,
                        }),
                      ],
                    }),
                  ],
                }),
            ),
          }),
        );
      } else {
        for (const [spkKey, entry] of Object.entries(labels)) {
          const meta = SPEAKER_ROLE_TAXONOMY[entry.role];
          const roleText =
            legalCase.area === LegalArea.CIVEL
              ? meta.labelCivel
              : meta.labelTrabalhista;
          const weightText = meta.weightLabel;
          speakerRows.push(
            new TableRow({
              children: [
                hearingName,
                entry.name ? `${entry.name} (${spkKey})` : spkKey,
                roleText,
                weightText,
              ].map(
                (cellText, colIdx) =>
                  new TableCell({
                    margins: { top: 60, bottom: 60, left: 100, right: 100 },
                    children: [
                      new Paragraph({
                        children: [
                          new TextRun({
                            text: cellText,
                            bold:
                              colIdx === 3 &&
                              (entry.evidentiaryWeight ===
                                'CONFESSION_CAPABLE' ||
                                entry.evidentiaryWeight === 'REDUCED'),
                            size: 19,
                            color:
                              colIdx === 3 &&
                              entry.evidentiaryWeight === 'CONFESSION_CAPABLE'
                                ? COLOR_SECRET
                                : colIdx === 3 &&
                                    entry.evidentiaryWeight === 'REDUCED'
                                  ? COLOR_AMBER
                                  : COLOR_TEXT,
                            font: FONT_FAMILY,
                          }),
                        ],
                      }),
                    ],
                  }),
              ),
            }),
          );
        }
      }
    }

    children.push(
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        borders: {
          top: { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER },
          bottom: { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER },
          left: { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER },
          right: { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER },
          insideHorizontal: {
            style: BorderStyle.SINGLE,
            size: 4,
            color: COLOR_BORDER,
          },
          insideVertical: {
            style: BorderStyle.SINGLE,
            size: 4,
            color: COLOR_BORDER,
          },
        },
        rows: speakerRows,
      }),
    );

    // BLOCO 3 — Depoimentos × Peças Escritas (PDFs)
    if (includeDocContradictions && docItems.length > 0) {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          spacing: { before: 220, after: 120 },
          children: [
            new TextRun({
              text: '3. Depoimentos × Peças Escritas (PDFs)',
              bold: true,
              size: 26,
              color: COLOR_ACCENT,
              font: FONT_FAMILY,
            }),
          ],
        }),
      );

      for (const item of docItems) {
        const categoryLabels: Record<string, string> = {
          ADMISSAO_RELEVANTE: 'ADMISSÃO RELEVANTE — CONFERIR NO ÁUDIO',
          POSSIVEL_CONTRADICAO: 'POSSÍVEL CONTRADIÇÃO — CONFERIR CONTEXTO',
          DIVERGENCIA_TEMPORAL: 'DIVERGÊNCIA TEMPORAL — CONFERIR NO ÁUDIO',
          DIVERGENCIA_NUMERICA: 'DIVERGÊNCIA NUMÉRICA — CONFERIR NO ÁUDIO',
          INFORMACAO_COMPLEMENTAR: 'INFORMAÇÃO COMPLEMENTAR — REVISAR',
          CONTEXTO_INSUFICIENTE: 'CONTEXTO INSUFICIENTE — OUVIR ENTORNO',
        };
        const categoryLabel = item.findingCategory
          ? categoryLabels[item.findingCategory]
          : undefined;
        const headingLabel = categoryLabel
          ? `${categoryLabel} · Severidade ${item.severity}`
          : item.isPotentialConfession
            ? `ADMISSÃO RELEVANTE (POSSÍVEL CONFISSÃO) · Severidade ${item.severity}`
            : item.contradictionType === 'ADMISSAO_FAVORAVEL'
              ? `ADMISSÃO FAVORÁVEL · Severidade ${item.severity}`
              : `POSSÍVEL CONTRADIÇÃO COM PEÇA · Severidade ${item.severity}`;

        children.push(
          new Paragraph({
            spacing: { before: 140, after: 60 },
            children: [
              new TextRun({
                text: headingLabel,
                bold: true,
                size: 22,
                color: item.isPotentialConfession ? COLOR_SECRET : COLOR_AMBER,
                font: FONT_FAMILY,
              }),
            ],
          }),
          new Paragraph({
            spacing: { after: 80 },
            children: [
              new TextRun({
                text: item.explanation,
                size: 21,
                color: COLOR_TEXT,
                font: FONT_FAMILY,
              }),
            ],
          }),
        );

        if (item.evidentiaryWarning) {
          children.push(
            new Paragraph({
              spacing: { after: 80 },
              children: [
                new TextRun({
                  text: `ALERTA PROBATÓRIO: ${item.evidentiaryWarning}`,
                  bold: true,
                  size: 19,
                  color: COLOR_AMBER,
                  font: FONT_FAMILY,
                }),
              ],
            }),
          );
        }

        children.push(
          ...makeForensicQuoteBlock(
            resolveCurrentQuoteText(item.videoQuote),
            formatQuoteSource(item.videoQuote, legalCase.area),
            resolveLiteralContext(
              item.videoQuote.meetingId,
              item.videoQuote.segmentIds,
              item.videoQuote.actualSegmentText,
              item.videoQuote.originalAiSegmentText,
            ),
          ),
          new Paragraph({
            spacing: { before: 40, after: 60 },
            children: [
              new TextRun({
                text: `Peça comparada: ${item.documentTitle} — Pág. ${item.documentPage}${item.documentAnchored ? ' (Ancorado na página)' : ''}: `,
                bold: true,
                size: 19,
                color: COLOR_TEXT,
                font: FONT_FAMILY,
              }),
              new TextRun({
                text: `"${item.documentExcerpt}"`,
                italics: true,
                size: 19,
                color: COLOR_MUTED,
                font: FONT_FAMILY,
              }),
            ],
          }),
          makeHumanStatusParagraph(item.id, reviews),
        );
      }
    }

    // BLOCO 4 — Contradições entre Depoentes (Multi-Vídeo)
    if (includeWitContradictions && witItems.length > 0) {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          spacing: { before: 220, after: 120 },
          children: [
            new TextRun({
              text: '4. Contradições entre Depoentes (Multi-Vídeo)',
              bold: true,
              size: 26,
              color: COLOR_ACCENT,
              font: FONT_FAMILY,
            }),
          ],
        }),
      );

      for (const item of witItems) {
        children.push(
          new Paragraph({
            spacing: { before: 140, after: 60 },
            children: [
              new TextRun({
                text: `${item.topic} · Severidade ${item.severity}`,
                bold: true,
                size: 22,
                color: COLOR_TEXT,
                font: FONT_FAMILY,
              }),
            ],
          }),
          new Paragraph({
            spacing: { after: 80 },
            children: [
              new TextRun({
                text: item.explanation,
                size: 21,
                color: COLOR_TEXT,
                font: FONT_FAMILY,
              }),
            ],
          }),
        );

        if (item.evidentiaryWarning) {
          children.push(
            new Paragraph({
              spacing: { after: 80 },
              shading: { type: ShadingType.CLEAR, fill: 'FEF3C7' },
              children: [
                new TextRun({
                  text: `ALERTA DE INFORMANTE: ${item.evidentiaryWarning}`,
                  bold: true,
                  size: 19,
                  color: COLOR_AMBER,
                  font: FONT_FAMILY,
                }),
              ],
            }),
          );
        }

        children.push(
          new Paragraph({
            spacing: { before: 40, after: 20 },
            children: [
              new TextRun({
                text: 'Declaração A:',
                bold: true,
                size: 20,
                color: COLOR_ACCENT,
                font: FONT_FAMILY,
              }),
            ],
          }),
          ...makeForensicQuoteBlock(
            resolveCurrentQuoteText(item.statementA),
            formatQuoteSource(item.statementA, legalCase.area),
            resolveLiteralContext(
              item.statementA.meetingId,
              item.statementA.segmentIds,
              item.statementA.actualSegmentText,
              item.statementA.originalAiSegmentText,
            ),
          ),
          new Paragraph({
            spacing: { before: 40, after: 20 },
            children: [
              new TextRun({
                text: 'Declaração B:',
                bold: true,
                size: 20,
                color: COLOR_ACCENT,
                font: FONT_FAMILY,
              }),
            ],
          }),
          ...makeForensicQuoteBlock(
            resolveCurrentQuoteText(item.statementB),
            formatQuoteSource(item.statementB, legalCase.area),
            resolveLiteralContext(
              item.statementB.meetingId,
              item.statementB.segmentIds,
              item.statementB.actualSegmentText,
              item.statementB.originalAiSegmentText,
            ),
          ),
          makeHumanStatusParagraph(item.id, reviews),
        );
      }
    }

    // BLOCO 5 — Matriz de Prova por Tese Jurídica
    if (includeThesisMatrix && matrixItems.length > 0) {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          spacing: { before: 220, after: 120 },
          children: [
            new TextRun({
              text: '5. Matriz de Prova por Tese Jurídica',
              bold: true,
              size: 26,
              color: COLOR_ACCENT,
              font: FONT_FAMILY,
            }),
          ],
        }),
      );

      for (const thesis of matrixItems) {
        if (thesis.criteria.length === 0) continue;
        children.push(
          new Paragraph({
            heading: HeadingLevel.HEADING_2,
            spacing: { before: 120, after: 80 },
            children: [
              new TextRun({
                text: thesis.thesisTitle,
                bold: true,
                size: 23,
                color: COLOR_TEXT,
                font: FONT_FAMILY,
              }),
            ],
          }),
        );

        const matrixRows: TableRow[] = [
          new TableRow({
            tableHeader: true,
            children: ['Requisito Legal', 'Status', 'Síntese Probatória'].map(
              (h) =>
                new TableCell({
                  shading: { type: ShadingType.CLEAR, fill: 'F3F4F6' },
                  margins: { top: 60, bottom: 60, left: 100, right: 100 },
                  children: [
                    new Paragraph({
                      children: [
                        new TextRun({
                          text: h,
                          bold: true,
                          size: 19,
                          color: COLOR_TEXT,
                          font: FONT_FAMILY,
                        }),
                      ],
                    }),
                  ],
                }),
            ),
          }),
          ...thesis.criteria.map(
            (c) =>
              new TableRow({
                children: [c.criterion, c.status, c.summary].map(
                  (val) =>
                    new TableCell({
                      margins: { top: 60, bottom: 60, left: 100, right: 100 },
                      children: [
                        new Paragraph({
                          children: [
                            new TextRun({
                              text: val,
                              size: 19,
                              color: COLOR_TEXT,
                              font: FONT_FAMILY,
                            }),
                          ],
                        }),
                      ],
                    }),
                ),
              }),
          ),
        ];

        children.push(
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            borders: {
              top: { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER },
              bottom: {
                style: BorderStyle.SINGLE,
                size: 4,
                color: COLOR_BORDER,
              },
              left: { style: BorderStyle.SINGLE, size: 4, color: COLOR_BORDER },
              right: {
                style: BorderStyle.SINGLE,
                size: 4,
                color: COLOR_BORDER,
              },
              insideHorizontal: {
                style: BorderStyle.SINGLE,
                size: 4,
                color: COLOR_BORDER,
              },
              insideVertical: {
                style: BorderStyle.SINGLE,
                size: 4,
                color: COLOR_BORDER,
              },
            },
            rows: matrixRows,
          }),
        );

        for (const c of thesis.criteria) {
          if (c.evidences.length === 0) continue;
          for (const ev of c.evidences) {
            children.push(
              ...makeForensicQuoteBlock(
                resolveCurrentQuoteText(ev),
                formatQuoteSource(ev, legalCase.area),
                resolveLiteralContext(
                  ev.meetingId,
                  ev.segmentIds,
                  ev.actualSegmentText,
                  ev.originalAiSegmentText,
                ),
              ),
            );
          }
          children.push(makeHumanStatusParagraph(c.id, reviews));
        }
      }
    }

    // BLOCO 6 — Incidentes Processuais (Preliminares / Nulidades)
    if (includeIncidents && incidentItems.length > 0) {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          spacing: { before: 220, after: 120 },
          children: [
            new TextRun({
              text: '6. Incidentes Processuais (Preliminares e Nulidades)',
              bold: true,
              size: 26,
              color: COLOR_ACCENT,
              font: FONT_FAMILY,
            }),
          ],
        }),
      );

      for (const inc of incidentItems) {
        children.push(
          new Paragraph({
            spacing: { before: 100, after: 40 },
            children: [
              new TextRun({
                text: `${inc.label} (${inc.type})`,
                bold: true,
                size: 21,
                color: COLOR_TEXT,
                font: FONT_FAMILY,
              }),
            ],
          }),
          ...makeForensicQuoteBlock(
            liveSegmentMap.get(`${inc.meetingId}:${inc.segmentId}`)?.text ??
              inc.verbatimQuote,
            formatQuoteSource(inc, legalCase.area),
            resolveLiteralContext(
              inc.meetingId,
              [inc.segmentId],
              inc.verbatimQuote,
            ),
          ),
          makeHumanStatusParagraph(inc.id, reviews),
        );
      }
    }

    // BLOCO 7 — Apêndice: Transcrição Rotulada
    if (includeFullTranscript) {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          spacing: { before: 240, after: 120 },
          children: [
            new TextRun({
              text: '7. Apêndice — Transcrição Rotulada das Audiências',
              bold: true,
              size: 26,
              color: COLOR_ACCENT,
              font: FONT_FAMILY,
            }),
          ],
        }),
      );

      for (const m of legalCase.meetings) {
        const segs = (
          normalizeTranscriptSegments(m.transcriptSegments) ?? []
        ).filter((s) => !onlyReviewedSegments || s.humanReviewed === true);
        if (segs.length === 0) continue;

        const labels = parseSpeakerLabels(m.speakerLabels);
        children.push(
          new Paragraph({
            heading: HeadingLevel.HEADING_2,
            spacing: { before: 140, after: 80 },
            children: [
              new TextRun({
                text: m.hearingLabel?.trim() || m.title,
                bold: true,
                size: 22,
                color: COLOR_TEXT,
                font: FONT_FAMILY,
              }),
            ],
          }),
        );

        for (const s of segs) {
          const spkKey = s.speaker?.trim() || 'Speaker 0';
          const label = labels?.[spkKey];
          const roleText = formatRoleLabel(label?.role, legalCase.area);
          const who = label?.name ? `${roleText} — ${label.name}` : roleText;
          const flags: string[] = [];
          if (s.originalText && s.originalText !== s.text) {
            flags.push('[Editado manualmente]');
          }
          if (s.humanReviewed) {
            flags.push(
              `[Conferida${s.reviewedByName ? ` por ${s.reviewedByName}` : ''}]`,
            );
          }

          children.push(
            new Paragraph({
              spacing: { before: 40, after: 60 },
              children: [
                new TextRun({
                  text: `[${formatMmSs(s.startSeconds)}] `,
                  bold: true,
                  size: 19,
                  color: COLOR_ACCENT,
                  font: FONT_FAMILY,
                }),
                new TextRun({
                  text: `${who}: `,
                  bold: true,
                  size: 19,
                  color: COLOR_TEXT,
                  font: FONT_FAMILY,
                }),
                new TextRun({
                  text: s.text,
                  size: 19,
                  color: COLOR_TEXT,
                  font: FONT_FAMILY,
                }),
                ...(flags.length > 0
                  ? [
                      new TextRun({
                        text: ` ${flags.join(' ')}`,
                        bold: true,
                        size: 17,
                        color: s.humanReviewed ? COLOR_GREEN : COLOR_AMBER,
                        font: FONT_FAMILY,
                      }),
                    ]
                  : []),
              ],
            }),
          );
        }
      }
    }

    const headerRuns: TextRun[] = [
      new TextRun({
        text: `CADERNO DE PROVA ORAL · ${legalCase.cnjNumber ? `CNJ ${legalCase.cnjNumber}` : legalCase.title}`,
        size: 16,
        color: COLOR_MUTED,
        font: FONT_FAMILY,
      }),
    ];
    if (legalCase.isSecretJustice) {
      headerRuns.push(
        new TextRun({
          text: '   |   SEGREDO DE JUSTIÇA — USO RESTRITO',
          bold: true,
          size: 16,
          color: COLOR_SECRET,
          font: FONT_FAMILY,
        }),
      );
    }

    const doc = new Document({
      creator: generatorName,
      title: `Oitiva — Caderno de Prova Oral - ${legalCase.cnjNumber || legalCase.title}`,
      description:
        'Oitiva — Caderno Forense de Prova Oral com ancoragem de áudio e supervisão humana.',
      sections: [
        {
          properties: {
            page: {
              size: {
                width: A4_WIDTH_TWIPS,
                height: A4_HEIGHT_TWIPS,
              },
              margin: {
                top: MARGIN_3CM,
                left: MARGIN_3CM,
                bottom: MARGIN_2CM,
                right: MARGIN_2CM,
              },
            },
          },
          headers: {
            default: new Header({
              children: [
                new Paragraph({
                  alignment: AlignmentType.LEFT,
                  children: headerRuns,
                }),
              ],
            }),
          },
          footers: {
            default: new Footer({
              children: [
                new Paragraph({
                  alignment: AlignmentType.RIGHT,
                  children: [
                    new TextRun({
                      text: legalCase.isSecretJustice
                        ? `CONFIDENCIAL · SEGREDO DE JUSTIÇA · Exportado por ${generatorName}${generatorEmail ? ` (${generatorEmail})` : ''} em ${generatedAtStr} · Página `
                        : `Oitiva — Caderno de Prova Oral · Gerado por ${generatorName} em ${generatedAtStr} · Página `,
                      bold: legalCase.isSecretJustice,
                      size: 16,
                      color: legalCase.isSecretJustice
                        ? COLOR_SECRET
                        : COLOR_MUTED,
                      font: FONT_FAMILY,
                    }),
                    new TextRun({
                      children: [PageNumber.CURRENT],
                      bold: legalCase.isSecretJustice,
                      size: 16,
                      color: legalCase.isSecretJustice
                        ? COLOR_SECRET
                        : COLOR_MUTED,
                      font: FONT_FAMILY,
                    }),
                    new TextRun({
                      text: ' de ',
                      bold: legalCase.isSecretJustice,
                      size: 16,
                      color: legalCase.isSecretJustice
                        ? COLOR_SECRET
                        : COLOR_MUTED,
                      font: FONT_FAMILY,
                    }),
                    new TextRun({
                      children: [PageNumber.TOTAL_PAGES],
                      bold: legalCase.isSecretJustice,
                      size: 16,
                      color: legalCase.isSecretJustice
                        ? COLOR_SECRET
                        : COLOR_MUTED,
                      font: FONT_FAMILY,
                    }),
                  ],
                }),
              ],
            }),
          },
          children,
        },
      ],
    });

    const buffer = await Packer.toBuffer(doc);
    const slug = sanitizeFileSlug(legalCase.cnjNumber || legalCase.title);
    const fileName = `caderno-prova-${slug}.docx`;

    await this.caseAccess
      .recordAudit({
        organizationId: actor.organizationId,
        caseId: legalCase.id,
        userId: actor.id,
        action: CaseAuditAction.EXPORT_DOCX,
        resourceType: 'CASE',
        resourceId: analysis?.id ?? legalCase.id,
        req,
        metadata: {
          analysisId: analysis?.id ?? null,
          onlyVerifiedFindings: onlyVerified,
          totalExportedFindings,
          verifiedCount,
          unverifiedCount,
          includeFullTranscript,
          isSecretJustice: legalCase.isSecretJustice,
          ...(exportJustification ? { exportJustification } : {}),
        },
      })
      .catch(() => undefined);

    return { buffer, fileName };
  }
}
