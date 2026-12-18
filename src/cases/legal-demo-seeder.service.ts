import { Injectable, Logger } from '@nestjs/common';
import {
  CaseAnalysisStatus,
  CaseDocumentStatus,
  CaseDocumentType,
  CaseMemberRole,
  CasePartySide,
  CourtCode,
  LegalArea,
  MediaRetentionPolicy,
  MediaType,
  MeetingSource,
  MeetingStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { verifyAndNormalizeCrossAnalysis } from './case-analysis.verifier.js';
import { LEGAL_THESES_CATALOG } from './legal-theses.constants.js';

@Injectable()
export class LegalDemoSeederService {
  private readonly logger = new Logger(LegalDemoSeederService.name);

  constructor(private readonly prisma: PrismaService) {}

  async seedDemoCaseForOrganization(params: {
    organizationId: string;
    userId: string;
    reviewerName?: string;
  }): Promise<{ caseId: string; created: boolean }> {
    const existing = await this.prisma.legalCase.findFirst({
      where: {
        organizationId: params.organizationId,
        isDemo: true,
      },
      select: { id: true },
    });

    if (existing) {
      return { caseId: existing.id, created: false };
    }

    const now = new Date();
    const horasExtrasThesis =
      LEGAL_THESES_CATALOG.find((t) => t.key === 'TRAB_HORAS_EXTRAS') ??
      LEGAL_THESES_CATALOG[0];

    const legalCase = await this.prisma.legalCase.create({
      data: {
        organizationId: params.organizationId,
        createdByUserId: params.userId,
        isDemo: true,
        cnjNumber: '0010842-77.2026.5.15.0042',
        title: 'Maria Clara Rocha × Metalúrgica Paulista Ltda. (Demo)',
        area: LegalArea.TRABALHISTA,
        court: CourtCode.TRT_15,
        representingSide: CasePartySide.AUTOR,
        clientPartyName: 'Maria Clara Rocha',
        opposingPartyName: 'Metalúrgica Paulista Ltda.',
        notes:
          'Processo trabalhista demonstrativo pré-carregado com 2 audiências rotuladas, 2 peças PDF e análise probatória cruzada pronta para explorar e exportar em Word (.docx).',
        isSecretJustice: false,
        mediaRetentionPolicy: MediaRetentionPolicy.DAYS_30,
        members: {
          create: {
            organizationId: params.organizationId,
            userId: params.userId,
            role: CaseMemberRole.OWNER,
          },
        },
      },
    });

    const docInicial = await this.prisma.caseDocument.create({
      data: {
        organizationId: params.organizationId,
        caseId: legalCase.id,
        uploadedByUserId: params.userId,
        docType: CaseDocumentType.PETICAO_INICIAL,
        title: 'Petição Inicial — Horas Extras e Intervalo Intrajornada',
        fileName: 'peticao-inicial-demo-trt15.pdf',
        s3Key: `demo/${params.organizationId}/${legalCase.id}/peticao-inicial.pdf`,
        fileSizeBytes: 148200,
        status: CaseDocumentStatus.READY,
        pageCount: 2,
        extractedText: [
          '[[PAGE:1]] EXCELENTÍSSIMO SENHOR DOUTOR JUIZ DA 2ª VARA DO TRABALHO DE CAMPINAS — TRT-15. Maria Clara Rocha ajuíza Reclamação Trabalhista em face de Metalúrgica Paulista Ltda. A reclamante laborava habitualmente das 07h30 às 19h30, com destaque para os períodos de fechamento mensal em que permanecia até as 19h30 sem registro correto no ponto eletrônico.',
          '[[PAGE:2]] Do intervalo intrajornada e ausência de cargo de confiança: nos períodos de fechamento do mês, a reclamante usufruía de apenas 20 minutos de intervalo para refeição. Jamais deteve poderes de gestão, mando ou demissão, dependendo de aprovação da diretoria para qualquer decisão administrativa.',
        ].join('\n'),
        structuredClaims: {
          party: 'AUTOR',
          items: [
            {
              id: 'cl-ini-1',
              topic: 'Jornada extraordinária sem registro no fechamento',
              summary:
                'Labor habitual das 07h30 às 19h30, sem registro completo no ponto eletrônico no fechamento do mês.',
              pageNumber: 1,
              excerpt:
                'laborava habitualmente das 07h30 às 19h30, com destaque para os períodos de fechamento mensal em que permanecia até as 19h30 sem registro correto no ponto eletrônico.',
              anchored: true,
            },
            {
              id: 'cl-ini-2',
              topic: 'Supressão parcial de intervalo e ausência de fidúcia',
              summary:
                'Intervalo real de 20 minutos e inexistência de poderes de gestão ou demissão.',
              pageNumber: 2,
              excerpt:
                'usufruía de apenas 20 minutos de intervalo para refeição. Jamais deteve poderes de gestão, mando ou demissão, dependendo de aprovação da diretoria.',
              anchored: true,
            },
          ],
        } as unknown as Prisma.InputJsonValue,
      },
    });

    const docContestacao = await this.prisma.caseDocument.create({
      data: {
        organizationId: params.organizationId,
        caseId: legalCase.id,
        uploadedByUserId: params.userId,
        docType: CaseDocumentType.CONTESTACAO,
        title: 'Contestação — Defesa da Reclamada',
        fileName: 'contestacao-demo-trt15.pdf',
        s3Key: `demo/${params.organizationId}/${legalCase.id}/contestacao.pdf`,
        fileSizeBytes: 162400,
        status: CaseDocumentStatus.READY,
        pageCount: 2,
        extractedText: [
          '[[PAGE:1]] CONTESTAÇÃO — Metalúrgica Paulista Ltda. A reclamada impugna integralmente o pedido de horas extras, sustentando que todos os horários trabalhados constam integralmente no ponto eletrônico sem exceções.',
          '[[PAGE:2]] Sustenta ainda que a reclamante sempre usufruiu de 1 hora integral de intervalo intrajornada em todos os dias do contrato e que exercia cargo de confiança nos termos do artigo 62, inciso II, da CLT, com autonomia plena de gestão e demissão.',
        ].join('\n'),
        structuredClaims: {
          party: 'REU',
          items: [
            {
              id: 'cl-con-1',
              topic: 'Impugnação de horas extras e ponto eletrônico',
              summary:
                'Alega que todos os horários constam integralmente no ponto eletrônico.',
              pageNumber: 1,
              excerpt:
                'todos os horários trabalhados constam integralmente no ponto eletrônico sem exceções.',
              anchored: true,
            },
            {
              id: 'cl-con-2',
              topic: 'Intervalo integral de 1 hora e cargo de confiança',
              summary:
                'Afirma 1 hora integral de almoço e cargo de confiança (art. 62, II, CLT).',
              pageNumber: 2,
              excerpt:
                'sempre usufruiu de 1 hora integral de intervalo intrajornada em todos os dias do contrato e que exercia cargo de confiança nos termos do artigo 62, inciso II, da CLT.',
              anchored: true,
            },
          ],
        } as unknown as Prisma.InputJsonValue,
      },
    });

    const m1Segments = [
      {
        id: 'S001',
        startSeconds: 4,
        endSeconds: 12,
        speaker: 'Speaker 0',
        text: 'Declaro aberta a audiência una. Vamos iniciar com o depoimento pessoal do preposto da Metalúrgica Paulista.',
      },
      {
        id: 'S002',
        startSeconds: 14,
        endSeconds: 22,
        speaker: 'Speaker 1',
        text: 'Senhor preposto, nos dias de fechamento mensal, qual era o tempo real de almoço e o horário de saída da reclamante?',
      },
      {
        id: 'S003',
        startSeconds: 24,
        endSeconds: 36,
        speaker: 'Speaker 2',
        text: 'Excelência, no fechamento do mês a equipe parava apenas 20 minutos para almoçar e ficava até 19h30 sem bater o ponto.',
        humanReviewed: true,
        reviewedByUserId: params.userId,
        reviewedByName: params.reviewerName || 'Sócio Responsável (Demo)',
        reviewedAt: now.toISOString(),
      },
      {
        id: 'S004',
        startSeconds: 38,
        endSeconds: 45,
        speaker: 'Speaker 1',
        text: 'A reclamante tinha autonomia para admitir ou demitir funcionários do setor sem autorização superior?',
      },
      {
        id: 'S005',
        startSeconds: 47,
        endSeconds: 56,
        speaker: 'Speaker 2',
        text: 'Não doutor, ela não podia demitir ninguém sem aprovação da diretoria e precisava assinar justificativa de atraso.',
      },
      {
        id: 'S006',
        startSeconds: 58,
        endSeconds: 67,
        speaker: 'Speaker 0',
        text: 'Indefiro a pergunta sobre faturamento global da fábrica por ser impertinente. Registrem-se os protestos do advogado em ata.',
      },
    ];

    const m1Labels = {
      'Speaker 0': {
        name: 'Dr. Henrique Vasconcelos',
        role: 'JUIZ',
        evidentiaryWeight: 'NEUTRAL',
      },
      'Speaker 1': {
        name: 'Dra. Beatriz Nogueira',
        role: 'ADVOGADO_AUTOR',
        evidentiaryWeight: 'NEUTRAL',
      },
      'Speaker 2': {
        name: 'Carlos Eduardo Lima',
        role: 'PREPOSTO_REU',
        evidentiaryWeight: 'CONFESSION_CAPABLE',
      },
    };

    const m1 = await this.prisma.meeting.create({
      data: {
        organizationId: params.organizationId,
        userId: params.userId,
        caseId: legalCase.id,
        isDemo: true,
        hearingLabel: 'Audiência Una — Depoimento Pessoal do Preposto',
        title: 'Audiência Una — Depoimento Pessoal do Preposto (Demo)',
        scheduledAt: now,
        videoUrl: `s3://demo-bucket/demo/${legalCase.id}/audiencia-1.mp3`,
        status: MeetingStatus.COMPLETED,
        source: MeetingSource.AUDIO_UPLOAD,
        mediaType: MediaType.AUDIO,
        mediaPurgedAt: now,
        mediaPurgedReason: 'DEMO_PRELOADED',
        recordingConsentConfirmed: true,
        recordingConsentConfirmedAt: now,
        analyzedAt: now,
        speakerLabels: m1Labels as unknown as Prisma.InputJsonValue,
        transcriptSegments: m1Segments as unknown as Prisma.InputJsonValue,
        humanReviewedSegmentsCount: 1,
      },
    });

    const m2Segments = [
      {
        id: 'S001',
        startSeconds: 3,
        endSeconds: 11,
        speaker: 'Speaker 0',
        text: 'Passamos à oitiva da testemunha da reclamante e, em seguida, da testemunha indicada pela reclamada.',
      },
      {
        id: 'S002',
        startSeconds: 13,
        endSeconds: 22,
        speaker: 'Speaker 1',
        text: 'Eu trabalhava na mesma bancada que a Maria Clara e confirmo que no fechamento do mês parávamos só 20 minutos para almoçar e saíamos às 19h30.',
      },
      {
        id: 'S003',
        startSeconds: 24,
        endSeconds: 33,
        speaker: 'Speaker 0',
        text: 'Acolho a contradita apresentada pela reclamante diante da amizade íntima declarada; o depoente Ricardo Souza será ouvido como informante, sem compromisso legal.',
      },
      {
        id: 'S004',
        startSeconds: 35,
        endSeconds: 45,
        speaker: 'Speaker 2',
        text: 'Na minha visão a Maria Clara sempre fazia uma hora cheia de almoço e nunca ficou depois das 17h30 sem bater o cartão de ponto.',
      },
      {
        id: 'S005',
        startSeconds: 47,
        endSeconds: 54,
        speaker: 'Speaker 0',
        text: 'Nada mais havendo, encerro a instrução processual. Razões finais remissivas ou em memoriais no prazo de cinco dias.',
      },
    ];

    const m2Labels = {
      'Speaker 0': {
        name: 'Dr. Henrique Vasconcelos',
        role: 'JUIZ',
        evidentiaryWeight: 'NEUTRAL',
      },
      'Speaker 1': {
        name: 'Ana Paula Ferreira',
        role: 'TESTEMUNHA_AUTOR',
        evidentiaryWeight: 'STANDARD_WITNESS',
      },
      'Speaker 2': {
        name: 'Ricardo Souza',
        role: 'INFORMANTE',
        evidentiaryWeight: 'REDUCED',
      },
    };

    const m2 = await this.prisma.meeting.create({
      data: {
        organizationId: params.organizationId,
        userId: params.userId,
        caseId: legalCase.id,
        isDemo: true,
        hearingLabel: 'Audiência Una — Oitiva de Testemunha e Informante',
        title: 'Audiência Una — Oitiva de Testemunha e Informante (Demo)',
        scheduledAt: now,
        videoUrl: `s3://demo-bucket/demo/${legalCase.id}/audiencia-2.mp3`,
        status: MeetingStatus.COMPLETED,
        source: MeetingSource.AUDIO_UPLOAD,
        mediaType: MediaType.AUDIO,
        mediaPurgedAt: now,
        mediaPurgedReason: 'DEMO_PRELOADED',
        recordingConsentConfirmed: true,
        recordingConsentConfirmedAt: now,
        analyzedAt: now,
        speakerLabels: m2Labels as unknown as Prisma.InputJsonValue,
        transcriptSegments: m2Segments as unknown as Prisma.InputJsonValue,
        humanReviewedSegmentsCount: 0,
      },
    });

    // Passa os achados pelo CaseAnalysisVerifier real para 100% de fidelidade estrutural
    const verifiedResult = verifyAndNormalizeCrossAnalysis({
      rawModelOutput: {
        executiveOverview:
          'O Preposto da Reclamada admitiu expressamente que, no fechamento do mês, o intervalo intrajornada era reduzido a 20 minutos e a jornada se estendia até 19h30 sem registro no ponto — contrariando diretamente a Contestação (págs. 1 e 2). Também afastou poderes de demissão (art. 62, II, CLT). O Informante Ricardo Souza apresentou versão oposta, sujeita a peso probatório reduzido.',
        documentContradictions: [
          {
            meetingId: m1.id,
            segmentIds: ['S003'],
            verbatimQuote:
              'no fechamento do mês a equipe parava apenas 20 minutos para almoçar e ficava até 19h30 sem bater o ponto.',
            documentId: docContestacao.id,
            documentPage: 2,
            documentExcerpt:
              'sempre usufruiu de 1 hora integral de intervalo intrajornada em todos os dias do contrato',
            contradictionType: 'POSSIVEL_CONFISSAO',
            severity: 'ALTA',
            explanation:
              'O Preposto da Reclamada (Carlos Eduardo Lima) admitiu supressão parcial do intervalo intrajornada (20 min) e labor até 19h30 sem registro no ponto, em contradição direta com a Contestação (pág. 2).',
          },
          {
            meetingId: m1.id,
            segmentIds: ['S005'],
            verbatimQuote:
              'ela não podia demitir ninguém sem aprovação da diretoria e precisava assinar justificativa de atraso.',
            documentId: docContestacao.id,
            documentPage: 2,
            documentExcerpt:
              'exercia cargo de confiança nos termos do artigo 62, inciso II, da CLT, com autonomia plena de gestão e demissão.',
            contradictionType: 'POSSIVEL_CONFISSAO',
            severity: 'ALTA',
            explanation:
              'Preposto descaracterizou o alegado cargo de confiança (art. 62, II, CLT) ao admitir ausência de poder de demissão e submissão a justificativa de atraso.',
          },
        ],
        witnessContradictions: [
          {
            topic: 'Duração do intervalo intrajornada e horário de saída',
            severity: 'ALTA',
            explanation:
              'A testemunha compromissada Ana Paula Ferreira confirmou intervalo de 20 minutos e saída às 19h30 no fechamento, enquanto o Informante Ricardo Souza afirmou 1 hora cheia de almoço e saída às 17h30.',
            statementA: {
              meetingId: m2.id,
              segmentIds: ['S002'],
              verbatimQuote:
                'no fechamento do mês parávamos só 20 minutos para almoçar e saíamos às 19h30.',
            },
            statementB: {
              meetingId: m2.id,
              segmentIds: ['S004'],
              verbatimQuote:
                'a Maria Clara sempre fazia uma hora cheia de almoço e nunca ficou depois das 17h30 sem bater o cartão de ponto.',
            },
          },
        ],
        thesisMatrix: [
          {
            thesisKey: horasExtrasThesis.key,
            thesisTitle: horasExtrasThesis.title,
            criteria: [
              {
                criterion: horasExtrasThesis.criteria[0],
                status: 'POSSIVEL_CONFISSAO',
                summary:
                  'Preposto admitiu labor até 19h30 sem bater o ponto nos períodos de fechamento mensal.',
                evidences: [
                  {
                    meetingId: m1.id,
                    segmentIds: ['S003'],
                    verbatimQuote:
                      'no fechamento do mês a equipe parava apenas 20 minutos para almoçar e ficava até 19h30 sem bater o ponto.',
                  },
                ],
              },
              {
                criterion: horasExtrasThesis.criteria[2],
                status: 'CONTRADITO',
                summary:
                  'Preposto e testemunha compromissada confirmaram 20 minutos de almoço; apenas o Informante alegou 1 hora integral.',
                evidences: [
                  {
                    meetingId: m2.id,
                    segmentIds: ['S002'],
                    verbatimQuote:
                      'no fechamento do mês parávamos só 20 minutos para almoçar e saíamos às 19h30.',
                  },
                  {
                    meetingId: m2.id,
                    segmentIds: ['S004'],
                    verbatimQuote:
                      'a Maria Clara sempre fazia uma hora cheia de almoço e nunca ficou depois das 17h30 sem bater o cartão de ponto.',
                  },
                ],
              },
              {
                criterion: horasExtrasThesis.criteria[3],
                status: 'PROVADO',
                summary:
                  'Preposto confirmou que a autora não podia demitir sem aprovação da diretoria e assinava justificativa de atraso.',
                evidences: [
                  {
                    meetingId: m1.id,
                    segmentIds: ['S005'],
                    verbatimQuote:
                      'ela não podia demitir ninguém sem aprovação da diretoria e precisava assinar justificativa de atraso.',
                  },
                ],
              },
            ],
          },
        ],
      },
      meetings: [
        {
          id: m1.id,
          title: m1.title,
          hearingLabel: m1.hearingLabel,
          transcriptSegments: m1Segments,
          speakerLabels: m1Labels,
        },
        {
          id: m2.id,
          title: m2.title,
          hearingLabel: m2.hearingLabel,
          transcriptSegments: m2Segments,
          speakerLabels: m2Labels,
        },
      ],
      documents: [
        {
          id: docInicial.id,
          docType: docInicial.docType,
          title: docInicial.title,
          pageCount: docInicial.pageCount,
          extractedText: docInicial.extractedText,
        },
        {
          id: docContestacao.id,
          docType: docContestacao.docType,
          title: docContestacao.title,
          pageCount: docContestacao.pageCount,
          extractedText: docContestacao.extractedText,
        },
      ],
      selectedTheses: [horasExtrasThesis],
    });

    // Deixa 1 achado (doc_1) pré-conferido por humano e os demais pendentes para demonstrar ambos os estados na UI e no .docx
    const initialFindingReviews = {
      doc_1: {
        verified: true,
        reviewedByUserId: params.userId,
        reviewedByName: params.reviewerName || 'Sócio Responsável (Demo)',
        reviewedAt: now.toISOString(),
        note: 'Exemplo de achado já conferido no áudio.',
      },
    };

    await this.prisma.caseAnalysis.create({
      data: {
        organizationId: params.organizationId,
        caseId: legalCase.id,
        createdByUserId: params.userId,
        status: CaseAnalysisStatus.COMPLETED,
        modelId: 'demo-preloaded',
        selectedTheses: [
          {
            key: horasExtrasThesis.key,
            title: horasExtrasThesis.title,
            area: horasExtrasThesis.area,
            criteria: horasExtrasThesis.criteria,
          },
        ] as unknown as Prisma.InputJsonValue,
        result: verifiedResult as unknown as Prisma.InputJsonValue,
        findingReviews:
          initialFindingReviews as unknown as Prisma.InputJsonValue,
        discardedUnanchoredCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        durationMs: 0,
      },
    });

    this.logger.log(
      `[LegalDemoSeeder] Processo Trabalhista Demo TRT-15 criado: caseId=${legalCase.id} orgId=${params.organizationId}`,
    );

    return { caseId: legalCase.id, created: true };
  }
}
