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
      expect(res.stats.discardReasons).toEqual(
        expect.objectContaining({
          negationMismatch: 1,
          numericMismatch: 1,
          unanchored: 1,
          missingSegment: 0,
        }),
      );
    });
  });

  describe('Verificador Forense V3 — PDF, Extenso, Quantificadores, Falante e Contexto ±1 (Fase 9)', () => {
    const v3Meeting = {
      id: 'm-v3',
      title: 'Audiência de Instrução V3',
      hearingLabel: 'Audiência Una V3',
      speakerLabels: {
        'Speaker 0': {
          name: 'Dr. Juiz Titular',
          role: 'JUIZ',
          evidentiaryWeight: 'NEUTRAL',
        },
        'Speaker 1': {
          name: 'Carlos Preposto',
          role: 'PREPOSTO_REU',
          evidentiaryWeight: 'CONFESSION_CAPABLE',
        },
        'Speaker 2': {
          name: 'Marcos Informante',
          role: 'INFORMANTE',
          evidentiaryWeight: 'REDUCED',
        },
        'Speaker 3': {
          name: 'Ana Testemunha',
          role: 'TESTEMUNHA_AUTOR',
          evidentiaryWeight: 'STANDARD_WITNESS',
        },
      },
      transcriptSegments: [
        {
          id: 'S001',
          startSeconds: 5,
          endSeconds: 14,
          speaker: 'Speaker 0',
          text: 'Doutor, pergunte ao preposto sobre o intervalo de almoço e tampouco deixe de perguntar sobre o ponto.',
        },
        {
          id: 'S002',
          startSeconds: 15,
          endSeconds: 28,
          speaker: 'Speaker 1',
          text: 'O reclamante tirava vinte minutos de almoço e meia hora no fechamento do mês sem registro de ponto.',
        },
        {
          id: 'S003',
          startSeconds: 30,
          endSeconds: 42,
          speaker: 'Speaker 2',
          text: 'Às vezes ficava até mais tarde, mas raramente passava de menos de dez minutos do horário.',
        },
        {
          id: 'S004',
          startSeconds: 44,
          endSeconds: 56,
          speaker: 'Speaker 3',
          text: 'Alguns funcionários faziam horas extras no sábado, mas ele tampouco recebia adicional noturno.',
        },
      ],
    };

    const v3Pdf = {
      id: 'doc-v3',
      docType: CaseDocumentType.CONTESTACAO,
      title: 'Contestação V3',
      pageCount: 2,
      extractedText: [
        '[[PAGE:1]] A reclamada sustenta que o autor não fazia horas extras e cumpria jornada até 18h00 com meia hora de pausa adicional eventualmente concedida.',
        '[[PAGE:2]] Segundo o controle interno, a empresa pagava corretamente todos os adicionais e o ponto era registrado integralmente.',
      ].join('\n'),
    };

    it('1. Rejeita omissão de "tampouco" no áudio (NEGATION_MISMATCH)', () => {
      const out = verifyVideoQuoteDetailed(
        v3Meeting,
        ['S004'],
        'ele recebia adicional noturno',
      );
      expect(out.quote).toBeNull();
      expect(out.reason).toBe('NEGATION_MISMATCH');
    });

    it('2. Rejeita injeção de "tampouco" no áudio (NEGATION_MISMATCH)', () => {
      const out = verifyVideoQuoteDetailed(
        v3Meeting,
        ['S002'],
        'O reclamante tampouco tirava vinte minutos de almoço',
      );
      expect(out.quote).toBeNull();
      expect(out.reason).toBe('NEGATION_MISMATCH');
    });

    it('3. Aprova equivalência por extenso "vinte minutos" <-> "20 minutos"', () => {
      const out = verifyVideoQuoteDetailed(
        v3Meeting,
        ['S002'],
        'O reclamante tirava 20 minutos de almoço',
      );
      expect(out.quote).not.toBeNull();
      expect(out.quote?.startSeconds).toBe(15);
    });

    it('4. Aprova equivalência temporal "meia hora" <-> "30 minutos"', () => {
      const out = verifyVideoQuoteDetailed(
        v3Meeting,
        ['S002'],
        '30 minutos no fechamento do mês sem registro de ponto',
      );
      expect(out.quote).not.toBeNull();
    });

    it('5. Rejeita divergência numérica por extenso "vinte minutos" vs. "trinta minutos" (NUMERIC_MISMATCH)', () => {
      const out = verifyVideoQuoteDetailed(
        v3Meeting,
        ['S002'],
        'O reclamante tirava trinta minutos de almoço',
      );
      expect(out.quote).toBeNull();
      expect(out.reason).toBe('NUMERIC_MISMATCH');
    });

    it('6. Rejeita divergência temporal "meia hora" vs. "uma hora" (NUMERIC_MISMATCH)', () => {
      const out = verifyVideoQuoteDetailed(
        v3Meeting,
        ['S002'],
        'uma hora no fechamento do mês sem registro de ponto',
      );
      expect(out.quote).toBeNull();
      expect(out.reason).toBe('NUMERIC_MISMATCH');
    });

    it('7. Rejeita inversão de quantificador "às vezes" -> "sempre" (QUANTIFIER_MISMATCH)', () => {
      const out = verifyVideoQuoteDetailed(
        v3Meeting,
        ['S003'],
        'Sempre ficava até mais tarde',
      );
      expect(out.quote).toBeNull();
      expect(out.reason).toBe('QUANTIFIER_MISMATCH');
    });

    it('8. Rejeita inversão de quantificador "menos de" -> "mais de" (QUANTIFIER_MISMATCH)', () => {
      const out = verifyVideoQuoteDetailed(
        v3Meeting,
        ['S003'],
        'passava de mais de dez minutos do horário',
      );
      expect(out.quote).toBeNull();
      expect(out.reason).toBe('QUANTIFIER_MISMATCH');
    });

    it('9. Rejeita inversão de quantificador "raramente" -> "todos os dias" (QUANTIFIER_MISMATCH)', () => {
      const out = verifyVideoQuoteDetailed(
        v3Meeting,
        ['S003'],
        'todos os dias passava de menos de dez minutos',
      );
      expect(out.quote).toBeNull();
      expect(out.reason).toBe('QUANTIFIER_MISMATCH');
    });

    it('10. Rejeita inversão de quantificador "alguns" -> "todos" (QUANTIFIER_MISMATCH)', () => {
      const out = verifyVideoQuoteDetailed(
        v3Meeting,
        ['S004'],
        'Todos funcionários faziam horas extras no sábado',
      );
      expect(out.quote).toBeNull();
      expect(out.reason).toBe('QUANTIFIER_MISMATCH');
    });

    it('11. PDF: rejeita omissão de negação ("não fazia horas extras" -> "fazia horas extras") com PDF_NEGATION_MISMATCH', () => {
      const res = verifyDocumentQuote(
        v3Pdf,
        1,
        'o autor fazia horas extras e cumpria jornada até 18h00',
      );
      expect(res.documentAnchored).toBe(false);
      expect(res.reason).toBe('PDF_NEGATION_MISMATCH');
    });

    it('12. PDF: rejeita número divergente ("18h00" -> "20h00") com PDF_NUMERIC_MISMATCH', () => {
      const res = verifyDocumentQuote(
        v3Pdf,
        1,
        'cumpria jornada até 20h00 com meia hora de pausa',
      );
      expect(res.documentAnchored).toBe(false);
      expect(res.reason).toBe('PDF_NUMERIC_MISMATCH');
    });

    it('13. PDF: rejeita colagem não contígua de palavras espalhadas com PDF_UNANCHORED', () => {
      const res = verifyDocumentQuote(
        v3Pdf,
        1,
        'reclamada autor adicional concedida horas pausa jornada',
      );
      expect(res.documentAnchored).toBe(false);
      expect(res.reason).toBe('PDF_UNANCHORED');
    });

    it('14. PDF: rejeita inversão de quantificador ("eventualmente" -> "sempre") com PDF_QUANTIFIER_MISMATCH', () => {
      const res = verifyDocumentQuote(
        v3Pdf,
        1,
        'pausa adicional sempre concedida',
      );
      expect(res.documentAnchored).toBe(false);
      expect(res.reason).toBe('PDF_QUANTIFIER_MISMATCH');
    });

    it('15. PDF: aprova equivalência fiel "meia hora" <-> "30 minutos" retornando actualDocumentText', () => {
      const res = verifyDocumentQuote(
        v3Pdf,
        1,
        'cumpria jornada até 18h com 30 minutos de pausa adicional eventualmente concedida',
      );
      expect(res.documentAnchored).toBe(true);
      expect(res.actualDocumentText).toContain('18h00');
    });

    it('16. Coerência de Falante: rejeita explicação atribuindo a "Preposto" ou "Juiz" quando papel real é incompatível e aprova quando compatível', () => {
      const res = verifyAndNormalizeCrossAnalysis({
        rawModelOutput: {
          documentContradictions: [
            {
              // Falante real é INFORMANTE, mas explicação diz "o Preposto admitiu" -> SPEAKER_ROLE_MISMATCH
              meetingId: 'M1',
              segmentIds: ['S003'],
              verbatimQuote: 'Às vezes ficava até mais tarde',
              documentId: 'doc-v3',
              documentPage: 1,
              documentExcerpt: 'o autor não fazia horas extras',
              explanation: 'O preposto admitiu que havia permanência após o horário.',
            },
            {
              // Falante real é TESTEMUNHA_AUTOR, mas explicação diz "o Juiz determinou" -> SPEAKER_ROLE_MISMATCH
              meetingId: 'M1',
              segmentIds: ['S004'],
              verbatimQuote: 'Alguns funcionários faziam horas extras no sábado',
              documentId: 'doc-v3',
              documentPage: 1,
              documentExcerpt: 'o autor não fazia horas extras',
              explanation: 'O juiz determinou que havia labor aos sábados.',
            },
            {
              // Falante real é PREPOSTO_REU e explicação menciona preposto -> APROVADO como ADMISSAO_RELEVANTE
              meetingId: 'M1',
              segmentIds: ['S002'],
              verbatimQuote:
                'O reclamante tirava 20 minutos de almoço e 30 minutos no fechamento do mês sem registro de ponto.',
              documentId: 'doc-v3',
              documentPage: 1,
              documentExcerpt: 'o autor não fazia horas extras e cumpria jornada até 18h00',
              findingCategory: 'ADMISSAO_RELEVANTE',
              divergenceReason: 'Fala menciona intervalo de 20 min sem ponto vs. contestação.',
              explanation: 'O preposto admitiu intervalo reduzido sem registro no ponto.',
            },
          ],
          witnessContradictions: [],
          thesisMatrix: [],
        },
        meetings: [v3Meeting],
        documents: [v3Pdf],
        selectedTheses: [LEGAL_THESES_CATALOG[0]],
        meetingAliasToId: new Map([['M1', 'm-v3']]),
      });

      expect(res.documentContradictions).toHaveLength(1);
      expect(res.documentContradictions[0].findingCategory).toBe(
        'ADMISSAO_RELEVANTE',
      );
      expect(res.documentContradictions[0].isPotentialConfession).toBe(true);
      expect(res.stats.discardReasons?.speakerRoleMismatch).toBe(2);
    });

    it('17. Contexto ±1: retorna prevSegmentText e nextSegmentText reais no meio, null no primeiro e null no último segmento', () => {
      const mid = verifyVideoQuoteDetailed(
        v3Meeting,
        ['S002'],
        'O reclamante tirava vinte minutos de almoço',
      );
      expect(mid.quote?.prevSegmentText).toContain('pergunte ao preposto');
      expect(mid.quote?.nextSegmentText).toContain('Às vezes ficava até mais tarde');
      expect(mid.quote?.prevSegment?.segmentId).toBe('S001');
      expect(mid.quote?.nextSegment?.segmentId).toBe('S003');

      const first = verifyVideoQuoteDetailed(
        v3Meeting,
        ['S001'],
        'pergunte ao preposto sobre o intervalo de almoço',
      );
      expect(first.quote?.prevSegmentText).toBeNull();
      expect(first.quote?.nextSegmentText).toContain('vinte minutos de almoço');

      const last = verifyVideoQuoteDetailed(
        v3Meeting,
        ['S004'],
        'Alguns funcionários faziam horas extras no sábado',
      );
      expect(last.quote?.prevSegmentText).toContain('Às vezes ficava até mais tarde');
      expect(last.quote?.nextSegmentText).toBeNull();
    });

    it('18. Classificação Granular: preserva enum válido e aplica fallback determinístico quando ausente/inválido', () => {
      const res = verifyAndNormalizeCrossAnalysis({
        rawModelOutput: {
          documentContradictions: [
            {
              meetingId: 'M1',
              segmentIds: ['S003'],
              verbatimQuote: 'Às vezes ficava até mais tarde',
              documentId: 'doc-v3',
              documentPage: 1,
              documentExcerpt: 'cumpria jornada até 18h00',
              findingCategory: 'VALOR_FORA_DO_ENUM',
              explanation: 'Divergência de horário entre depoimento e contestação.',
            },
            {
              meetingId: 'M1',
              segmentIds: ['S004'],
              verbatimQuote: 'Alguns funcionários faziam horas extras no sábado',
              documentId: 'doc-v3',
              documentPage: 1,
              documentExcerpt: 'o autor não fazia horas extras',
              findingCategory: 'CONTEXTO_INSUFICIENTE',
              explanation: 'Trecho isolado sobre outros empregados aos sábados.',
            },
          ],
          witnessContradictions: [],
          thesisMatrix: [],
        },
        meetings: [v3Meeting],
        documents: [v3Pdf],
        selectedTheses: [LEGAL_THESES_CATALOG[0]],
        meetingAliasToId: new Map([['M1', 'm-v3']]),
      });

      expect(res.documentContradictions).toHaveLength(2);
      expect(res.documentContradictions[0].findingCategory).toBe(
        'DIVERGENCIA_TEMPORAL',
      );
      expect(res.documentContradictions[1].findingCategory).toBe(
        'CONTEXTO_INSUFICIENTE',
      );
      expect(res.documentContradictions[0].divergenceReason).toBeTruthy();
    });
  });
});
