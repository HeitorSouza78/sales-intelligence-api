import { CaseDocumentType } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import {
  INFORMANT_EVIDENTIARY_WARNING,
  scanProceduralIncidents,
  verifyAndNormalizeCrossAnalysis,
  verifyDocumentQuote,
  verifyVideoQuote,
  verifyVideoQuoteDetailed,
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

  describe('Verificador Forense V2 — 4 Travas Anti-Inversão (Fase 6B)', () => {
    const v2Meeting = {
      id: 'm-v2',
      title: 'Audiência de Instrução V2',
      hearingLabel: 'Depoimento Testemunha',
      speakerLabels: {
        'Speaker 1': {
          name: 'Maria Souza',
          role: 'TESTEMUNHA_AUTOR',
          evidentiaryWeight: 'STANDARD_WITNESS',
        },
      },
      transcriptSegments: [
        {
          id: 'S001',
          startSeconds: 10,
          endSeconds: 22,
          speaker: 'Speaker 1',
          text: 'Eu não recebia horas extras e sempre batia o ponto na portaria principal.',
        },
        {
          id: 'S002',
          startSeconds: 25,
          endSeconds: 38,
          speaker: 'Speaker 1',
          text: 'O expediente começava às 08h00 e ele saía às 19h30 todos os dias úteis.',
        },
        {
          id: 'S003',
          startSeconds: 40,
          endSeconds: 55,
          speaker: 'Speaker 1',
          text: 'Na segunda-feira o gerente pediu relatórios. Depois fomos ao almoço no refeitório. No fim da tarde o caminhão chegou no galpão com mercadorias.',
        },
        {
          id: 'S004',
          startSeconds: 60,
          endSeconds: 74,
          speaker: 'Speaker 1',
          text: 'Ele trabalhava em câmara fria a -15 graus sem EPI adequado.',
          originalText:
            'Ele trabalhava em camara fria a menos quinze graus sem equipamento.',
        },
      ],
    };

    it('Trava 2: rejeita omissão de negação ("eu não recebia horas extras" vs. "eu recebia horas extras") com NEGATION_MISMATCH', () => {
      const outcome = verifyVideoQuoteDetailed(
        v2Meeting,
        ['S001'],
        'Eu recebia horas extras',
      );
      expect(outcome.quote).toBeNull();
      expect(outcome.reason).toBe('NEGATION_MISMATCH');
    });

    it('Trava 2: rejeita injeção de negação inexistente ("sempre batia o ponto" vs. "nunca batia o ponto") com NEGATION_MISMATCH', () => {
      const outcome = verifyVideoQuoteDetailed(
        v2Meeting,
        ['S001'],
        'Eu nunca batia o ponto na portaria principal',
      );
      expect(outcome.quote).toBeNull();
      expect(outcome.reason).toBe('NEGATION_MISMATCH');
    });

    it('Trava 3: rejeita alteração de horário/número ("saía às 19h30" vs. "saía às 21h30") com NUMERIC_MISMATCH', () => {
      const outcome = verifyVideoQuoteDetailed(
        v2Meeting,
        ['S002'],
        'ele saía às 21h30 todos os dias úteis',
      );
      expect(outcome.quote).toBeNull();
      expect(outcome.reason).toBe('NUMERIC_MISMATCH');

      // Mesmo horário em formato equivalente (19:30 vs 19h30) deve ser aceito
      const validOutcome = verifyVideoQuoteDetailed(
        v2Meeting,
        ['S002'],
        'ele saía às 19:30 todos os dias úteis',
      );
      expect(validOutcome.quote).not.toBeNull();
      expect(validOutcome.quote?.anchored).toBe(true);
    });

    it('Trava 1: rejeita colagem não-contígua de palavras soltas distantes com UNANCHORED', () => {
      const outcome = verifyVideoQuoteDetailed(
        v2Meeting,
        ['S003'],
        'gerente almoço caminhão mercadorias relatórios segunda refeitório',
      );
      expect(outcome.quote).toBeNull();
      expect(outcome.reason).toBe('UNANCHORED');
    });

    it('Trava 4: aprova citação fiel sobre texto editado na Fase 2 e preserva actualSegmentText + originalAiSegmentText', () => {
      const outcome = verifyVideoQuoteDetailed(
        v2Meeting,
        ['S004'],
        'Ele trabalhava em câmara fria a -15 graus sem EPI adequado',
      );
      expect(outcome.quote).not.toBeNull();
      expect(outcome.quote?.actualSegmentText).toBe(
        'Ele trabalhava em câmara fria a -15 graus sem EPI adequado.',
      );
      expect(outcome.quote?.originalAiSegmentText).toBe(
        'Ele trabalhava em camara fria a menos quinze graus sem equipamento.',
      );
    });

    it('verifyAndNormalizeCrossAnalysis contabiliza discardReasons detalhados (negationMismatch, numericMismatch, unanchored)', () => {
      const res = verifyAndNormalizeCrossAnalysis({
        rawModelOutput: {
          executiveOverview: 'Teste de motivos de descarte V2.',
          documentContradictions: [
            {
              meetingId: 'M1',
              segmentIds: ['S001'],
              verbatimQuote: 'Eu recebia horas extras',
              documentId: 'doc-1',
              documentPage: 2,
              documentExcerpt: 'impugna horas extras',
              contradictionType: 'CONTRADICAO_PECA',
              severity: 'ALTA',
              explanation: 'Inversão de negação.',
            },
            {
              meetingId: 'M1',
              segmentIds: ['S002'],
              verbatimQuote: 'ele saía às 21h30 todos os dias úteis',
              documentId: 'doc-1',
              documentPage: 2,
              documentExcerpt: 'impugna horas extras',
              contradictionType: 'CONTRADICAO_PECA',
              severity: 'ALTA',
              explanation: 'Alteração de horário.',
            },
            {
              meetingId: 'M1',
              segmentIds: ['S003'],
              verbatimQuote:
                'gerente almoço caminhão mercadorias relatórios segunda refeitório',
              documentId: 'doc-1',
              documentPage: 2,
              documentExcerpt: 'impugna horas extras',
              contradictionType: 'CONTRADICAO_PECA',
              severity: 'MEDIA',
              explanation: 'Colagem artificial.',
            },
          ],
          witnessContradictions: [],
          thesisMatrix: [],
        },
        meetings: [v2Meeting],
        documents,
        selectedTheses: [LEGAL_THESES_CATALOG[0]],
        meetingAliasToId: new Map([['M1', 'm-v2']]),
      });

      expect(res.documentContradictions).toHaveLength(0);
      expect(res.stats.discardedUnanchoredCount).toBe(3);
      expect(res.stats.discardReasons).toEqual({
        negationMismatch: 1,
        numericMismatch: 1,
        unanchored: 1,
        missingSegment: 0,
      });
    });
  });
});
