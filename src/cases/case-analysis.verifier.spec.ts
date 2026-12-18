import { CaseDocumentType } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import {
  INFORMANT_EVIDENTIARY_WARNING,
  scanProceduralIncidents,
  verifyAndNormalizeCrossAnalysis,
  verifyDocumentQuote,
  verifyVideoQuote,
} from './case-analysis.verifier';
import { LEGAL_THESES_CATALOG } from './legal-theses.constants';

describe('case-analysis.verifier (Guardrails Forenses Anti-Alucinação)', () => {
  const meetings = [
    {
      id: 'm-1',
      title: 'Audiência Una - Parte 1',
      hearingLabel: 'Depoimento Preposto',
      speakerLabels: {
        'Speaker 0': {
          name: 'Dr. Carlos',
          role: 'JUIZ',
          evidentiaryWeight: 'NEUTRAL',
        },
        'Speaker 1': {
          name: 'João Silva',
          role: 'PREPOSTO_REU',
          evidentiaryWeight: 'CONFESSION_CAPABLE',
        },
      },
      transcriptSegments: [
        {
          id: 'S001',
          startSeconds: 10,
          endSeconds: 18,
          speaker: 'Speaker 0',
          text: 'Indefiro a pergunta por ser impertinente ao feito.',
        },
        {
          id: 'S002',
          startSeconds: 20,
          endSeconds: 30,
          speaker: 'Speaker 1',
          // Texto já editado manualmente na Fase 2!
          text: 'Confirmo que o reclamante trabalhava ate as vinte horas sem registro no cartao de ponto.',
          originalText: 'Confirmo que o reclamante trabalhava ate vinte horas.',
        },
      ],
    },
    {
      id: 'm-2',
      title: 'Audiência Una - Parte 2',
      hearingLabel: 'Oitiva Informante e Testemunha',
      speakerLabels: {
        'Speaker 0': {
          name: 'Roberto Amigo',
          role: 'INFORMANTE',
          evidentiaryWeight: 'REDUCED',
        },
        'Speaker 1': {
          name: 'Dra. Paula',
          role: 'ADVOGADO_AUTOR',
          evidentiaryWeight: 'NEUTRAL',
        },
      },
      transcriptSegments: [
        {
          id: 'S001',
          startSeconds: 5,
          endSeconds: 14,
          speaker: 'Speaker 1',
          text: 'Excelência, apresento contradita e registro meus protestos em ata.',
        },
        {
          id: 'S002',
          startSeconds: 15,
          endSeconds: 24,
          speaker: 'Speaker 0',
          text: 'O reclamante sempre saia as dezessete horas pontualmente e batia o ponto.',
        },
      ],
    },
  ];

  const documents = [
    {
      id: 'doc-1',
      docType: CaseDocumentType.CONTESTACAO,
      title: 'Contestação da Reclamada',
      pageCount: 2,
      extractedText:
        '[[PAGE:1]] Preliminar de inepcia.\n[[PAGE:2]] A reclamada impugna horas extras e afirma que toda a jornada era integralmente registrada no cartao de ponto eletronico.',
    },
  ];

  it('verifyVideoQuote aprova citação normalizada (>= 70%) sobre texto editado na Fase 2 e descarta alucinação', () => {
    const ok = verifyVideoQuote(
      meetings[0],
      ['S002'],
      'confirmo que o reclamante trabalhava ate as vinte horas sem registro no cartao de ponto',
    );
    expect(ok).not.toBeNull();
    expect(ok?.startSeconds).toBe(20);
    expect(ok?.speakerRole).toBe('PREPOSTO_REU');
    expect(ok?.evidentiaryWeight).toBe('CONFESSION_CAPABLE');

    const hallucinated = verifyVideoQuote(
      meetings[0],
      ['S002'],
      'A empresa pagou um bonus de cinquenta mil reais em especie no Natal',
    );
    expect(hallucinated).toBeNull();
  });

  it('verifyDocumentQuote valida ancoragem literal na página específica [[PAGE:N]]', () => {
    const anchored = verifyDocumentQuote(
      documents[0],
      2,
      'toda a jornada era integralmente registrada no cartao de ponto eletronico',
    );
    expect(anchored.documentAnchored).toBe(true);

    const wrongPage = verifyDocumentQuote(
      documents[0],
      1,
      'toda a jornada era integralmente registrada no cartao de ponto eletronico',
    );
    expect(wrongPage.documentAnchored).toBe(false);
  });

  it('verifyAndNormalizeCrossAnalysis marca isPotentialConfession para PREPOSTO_REU vs CONTESTACAO, descarta alucinações e anexa evidentiaryWarning para INFORMANTE', () => {
    const res = verifyAndNormalizeCrossAnalysis({
      rawModelOutput: {
        executiveOverview: 'Preposto contradisse a contestação sobre ponto.',
        documentContradictions: [
          {
            meetingId: 'M1',
            segmentIds: ['S002'],
            verbatimQuote:
              'Confirmo que o reclamante trabalhava ate as vinte horas sem registro no cartao de ponto.',
            documentId: 'doc-1',
            documentPage: 2,
            documentExcerpt:
              'toda a jornada era integralmente registrada no cartao de ponto eletronico',
            contradictionType: 'CONTRADICAO_PECA',
            severity: 'MEDIA',
            explanation:
              'Preposto admitiu jornada sem registro contrariando a contestação.',
          },
          {
            // Alucinação -> deve ser descartada!
            meetingId: 'M1',
            segmentIds: ['S002'],
            verbatimQuote: 'Fala totalmente inventada que não existe no áudio.',
            documentId: 'doc-1',
            documentPage: 2,
            documentExcerpt: 'qualquer trecho',
            contradictionType: 'CONTRADICAO_PECA',
            severity: 'ALTA',
            explanation: 'Invenção do modelo.',
          },
        ],
        witnessContradictions: [
          {
            topic: 'Horário de saída e registro de ponto',
            severity: 'ALTA',
            explanation:
              'Preposto afirmou saída às 20h sem ponto enquanto informante disse 17h com ponto.',
            statementA: {
              meetingId: 'M1',
              segmentIds: ['S002'],
              verbatimQuote:
                'Confirmo que o reclamante trabalhava ate as vinte horas sem registro no cartao de ponto.',
            },
            statementB: {
              meetingId: 'M2',
              segmentIds: ['S002'],
              verbatimQuote:
                'O reclamante sempre saia as dezessete horas pontualmente e batia o ponto.',
            },
          },
        ],
        thesisMatrix: [
          {
            thesisKey: 'TRAB_HORAS_EXTRAS',
            thesisTitle: 'Horas Extras & Intervalo Intrajornada',
            criteria: [
              {
                criterion: 'Controle de jornada',
                status: 'POSSIVEL_CONFISSAO',
                summary: 'Preposto admitiu ausência de registro.',
                evidences: [
                  {
                    meetingId: 'M1',
                    segmentIds: ['S002'],
                    verbatimQuote:
                      'Confirmo que o reclamante trabalhava ate as vinte horas sem registro no cartao de ponto.',
                  },
                ],
              },
            ],
          },
        ],
      },
      meetings,
      documents,
      selectedTheses: [LEGAL_THESES_CATALOG[0]],
      meetingAliasToId: new Map([
        ['M1', 'm-1'],
        ['M2', 'm-2'],
      ]),
    });

    expect(res.stats.discardedUnanchoredCount).toBe(1);
    expect(res.documentContradictions).toHaveLength(1);
    expect(res.documentContradictions[0].isPotentialConfession).toBe(true);
    expect(res.documentContradictions[0].contradictionType).toBe(
      'POSSIVEL_CONFISSAO',
    );
    expect(res.documentContradictions[0].documentAnchored).toBe(true);

    expect(res.witnessContradictions).toHaveLength(1);
    expect(res.witnessContradictions[0].evidentiaryWarning).toBe(
      INFORMANT_EVIDENTIARY_WARNING,
    );

    expect(res.proceduralIncidents.length).toBeGreaterThanOrEqual(3);
  });

  it('scanProceduralIncidents detecta contradita, protesto e indeferimento em múltiplos vídeos', () => {
    const incidents = scanProceduralIncidents(meetings);
    const types = new Set(incidents.map((i) => i.type));
    expect(types.has('INDEFERIMENTO_PERGUNTA')).toBe(true);
    expect(types.has('CONTRADITA')).toBe(true);
    expect(types.has('PROTESTO')).toBe(true);
  });
});
