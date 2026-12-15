import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import {
  ActionItemType,
  MediaType,
  MeetingSource,
  MeetingStatus,
  Prisma,
  ProposedActionStatus,
  ProposedActionType,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';

export interface SeedDemoResult {
  alreadyExisted: boolean;
  meetingId: string;
  prospectAccountId: string | null;
  briefingId?: string | null;
}

@Injectable()
export class TrialDemoSeederService {
  private readonly logger = new Logger(TrialDemoSeederService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Popula de forma idempotente 1 conta exemplo ("TechNova Logística"),
   * 1 reunião COMPLETED com isDemo=true (não consome cota do Trial),
   * 3 ProposedActions prontas e 1 PreCallBriefing.
   */
  async seedDemoForOrganization(params: {
    organizationId: string;
    userId: string;
  }): Promise<SeedDemoResult> {
    const existingDemo = await this.prisma.meeting.findFirst({
      where: {
        organizationId: params.organizationId,
        isDemo: true,
      },
      select: { id: true, prospectAccountId: true },
    });

    if (existingDemo) {
      return {
        alreadyExisted: true,
        meetingId: existingDemo.id,
        prospectAccountId: existingDemo.prospectAccountId,
      };
    }

    const now = new Date();
    const meetingId = randomUUID();

    const result = await this.prisma.$transaction(async (tx) => {
      let account = await tx.prospectAccount.findFirst({
        where: {
          organizationId: params.organizationId,
          domain: 'technova.com.br',
        },
      });

      if (!account) {
        account = await tx.prospectAccount.create({
          data: {
            organizationId: params.organizationId,
            name: 'TechNova Logística',
            domain: 'technova.com.br',
            primaryContactEmail: 'roberto@technova.com.br',
            participantEmails: [
              'roberto@technova.com.br',
              'camila.compras@technova.com.br',
            ] as Prisma.InputJsonValue,
            crmDealTitle: 'Expansão Comercial — TechNova Logística',
            lastMeetingAt: now,
          },
        });
      }

      const transcriptSegments = [
        {
          segmentId: 'S001',
          startSeconds: 0,
          endSeconds: 14,
          speaker: 'Speaker 0',
          text: 'Oi Roberto, obrigado pelo tempo. Estou gravando esta conversa para registrar nossos combinados e próximos passos, tudo bem?',
        },
        {
          segmentId: 'S002',
          startSeconds: 15,
          endSeconds: 29,
          speaker: 'Speaker 1',
          text: 'Tudo ótimo, pode gravar sim. Hoje nosso maior gargalo na TechNova é que os vendedores esquecem de atualizar o Pipedrive depois das ligações.',
        },
        {
          segmentId: 'S003',
          startSeconds: 30,
          endSeconds: 48,
          speaker: 'Speaker 0',
          text: 'Entendi perfeitamente. Quantas horas por semana o time perde preenchendo CRM manualmente hoje?',
        },
        {
          segmentId: 'S004',
          startSeconds: 49,
          endSeconds: 67,
          speaker: 'Speaker 1',
          text: 'Pelo menos cinco horas por vendedor. Mas confesso que o valor anual de quarenta e oito mil reais ficou um pouco acima do orçamento deste trimestre.',
        },
        {
          segmentId: 'S005',
          startSeconds: 68,
          endSeconds: 86,
          speaker: 'Speaker 0',
          text: 'Faz total sentido olhar o fluxo de caixa do trimestre. Se reduzirmos essas 5 horas por vendedor, o retorno se paga ainda no primeiro mês.',
        },
        {
          segmentId: 'S006',
          startSeconds: 87,
          endSeconds: 104,
          speaker: 'Speaker 1',
          text: 'Concordo com o ROI. A minha dúvida técnica é sobre o prazo de ativação e se conecta nativamente com o nosso Pipedrive.',
        },
        {
          segmentId: 'S007',
          startSeconds: 105,
          endSeconds: 125,
          speaker: 'Speaker 0',
          text: 'Eu garanto a integração nativa com o Pipedrive rodando em até 10 dias úteis após a assinatura, com acompanhamento dedicado.',
        },
        {
          segmentId: 'S008',
          startSeconds: 126,
          endSeconds: 142,
          speaker: 'Speaker 1',
          text: 'Excelente. Se você conseguir mandar a proposta revisada com pagamento trimestral até quinta-feira às 14h, eu já levo para a Camila de Compras aprovar.',
        },
        {
          segmentId: 'S009',
          startSeconds: 143,
          endSeconds: 158,
          speaker: 'Speaker 0',
          text: 'Combinado! Envio a proposta trimestral até quinta-feira às 14h e deixamos nossa próxima call agendada para segunda às 10h com a Camila.',
        },
        {
          segmentId: 'S010',
          startSeconds: 159,
          endSeconds: 170,
          speaker: 'Speaker 1',
          text: 'Fechado, segunda às 10h está confirmado no meu calendário. Obrigado!',
        },
      ];

      const objections = [
        {
          category: 'Preço / Orçamento',
          objection:
            'Valor anual de R$ 48.000 acima do orçamento disponível para este trimestre.',
          timestampSeconds: 49,
          severity: 'HIGH',
          handlingFeedback:
            'Bom redirecionamento para ROI de 5h/semana economizadas e flexibilização trimestral.',
          segmentIds: ['S004'],
          verbatimQuote:
            'valor anual de quarenta e oito mil reais ficou um pouco acima do orçamento deste trimestre',
          verified: true,
        },
      ];

      const talkMetrics = {
        sellerTalkPercent: 48,
        prospectTalkPercent: 52,
        longestMonologueSeconds: 20,
        sellerQuestionsCount: 3,
        speakerMapping: { 'Speaker 0': 'Vendedor', 'Speaker 1': 'Roberto (TechNova)' },
      };

      const dealHealth = {
        status: 'HOT',
        winProbability: 78,
        positiveSignals: [
          'Dor quantificada: 5h/semana perdidas por vendedor atualizando CRM',
          'Próxima call confirmada para segunda às 10h com decisora de Compras (Camila)',
        ],
        redFlags: [
          'Orçamento anual apertado no trimestre atual (requer opção trimestral)',
        ],
        mutualActionPlan: [
          {
            step: 'Enviar proposta revisada com condição de pagamento trimestral',
            owner: 'SELLER',
            dueDateText: 'quinta-feira às 14h',
          },
          {
            step: 'Revisar proposta com Camila (Compras) para aprovação',
            owner: 'PROSPECT',
            dueDateText: 'sexta-feira',
          },
          {
            step: 'Call de fechamento com Roberto e Camila',
            owner: 'SELLER',
            dueDateText: 'segunda-feira às 10h',
          },
        ],
      };

      const coachingRewrites = [
        {
          topic: 'Ancoragem de Prazo de Implantação',
          timestampSeconds: 105,
          whatYouSaid:
            'Eu garanto a integração nativa com o Pipedrive rodando em até 10 dias úteis após a assinatura.',
          whatToSayNext:
            'Nosso onboarding padrão conecta o Pipedrive em 10 dias úteis assim que o acesso OAuth for liberado pela equipe de vocês — conseguimos marcar essa liberação já no Dia 1?',
          rationale:
            'Condiciona o SLA de 10 dias úteis à dependência do cliente, reduzindo risco de churn na implantação.',
          segmentIds: ['S007'],
          verified: true,
        },
      ];

      const handoffAudit = {
        promises: [
          {
            category: 'INTEGRACAO_TECNICA',
            promise:
              'Integração nativa com o Pipedrive rodando em até 10 dias úteis após assinatura',
            timestampSeconds: 105,
            riskLevel: 'MEDIUM',
            alertNote: 'Validar janela de disponibilidade do admin do Pipedrive da TechNova.',
            segmentIds: ['S007'],
            verbatimQuote:
              'Eu garanto a integração nativa com o Pipedrive rodando em até 10 dias úteis após a assinatura',
            verified: true,
          },
          {
            category: 'PRAZO',
            promise:
              'Envio da proposta revisada com pagamento trimestral até quinta-feira às 14h',
            timestampSeconds: 143,
            riskLevel: 'LOW',
            segmentIds: ['S009'],
            verbatimQuote:
              'Envio a proposta trimestral até quinta-feira às 14h',
            verified: true,
          },
        ],
        handoffSummary:
          'TechNova Logística prioriza integração nativa com Pipedrive e redução de 5h/semana em atualização manual de CRM. Próximo passo datado: envio da proposta trimestral até quinta 14h e call com Compras (Camila) na segunda 10h.',
      };

      const whatsappKit = {
        immediateFollowUp:
          'Oi Roberto! Obrigado pela conversa hoje. Conforme combinamos, até quinta às 14h te envio a proposta com opção trimestral para você alinhar com a Camila antes da nossa call de segunda às 10h.',
        followUp48h:
          'Oi Roberto, passando para confirmar se recebeu a proposta trimestral e se ficou alguma dúvida técnica sobre a integração com o Pipedrive antes de segunda às 10h.',
        audioScript30s:
          'Fala Roberto, passando rapidinho em áudio só para confirmar nossos combinados: quinta às 14h a proposta trimestral está no seu e-mail e segunda às 10h alinhamos os detalhes finais com a Camila. Abraço!',
        managerDigest:
          'Deal Quente (78%) — TechNova Logística: dor clara (5h/sem no CRM), objeção de caixa contornada com plano trimestral. Atenção à promessa de go-live Pipedrive em 10 dias úteis.',
      };

      await tx.meeting.create({
        data: {
          id: meetingId,
          organizationId: params.organizationId,
          userId: params.userId,
          prospectAccountId: account.id,
          isDemo: true,
          analyzedAt: now,
          title: 'Demonstração Comercial — TechNova Logística (Call Demo)',
          scheduledAt: now,
          videoUrl: `s3://demo/meetings/${params.userId}/${meetingId}/audio.ogg`,
          audioUrl: `s3://demo/meetings/${params.userId}/${meetingId}/audio.ogg`,
          mediaType: MediaType.AUDIO,
          mediaMimeType: 'audio/ogg',
          mediaS3Key: `meetings/${params.userId}/${meetingId}/audio.ogg`,
          source: MeetingSource.WHATSAPP_AUDIO,
          status: MeetingStatus.COMPLETED,
          recordingConsentConfirmed: true,
          recordingConsentConfirmedAt: now,
          consentDisclosureMode: 'VERBAL_DISCLOSURE_CONFIRMED',
          transcriptSegments: transcriptSegments as Prisma.InputJsonValue,
          objections: objections as Prisma.InputJsonValue,
          talkMetrics: talkMetrics as Prisma.InputJsonValue,
          dealHealth: dealHealth as Prisma.InputJsonValue,
          coachingRewrites: coachingRewrites as Prisma.InputJsonValue,
          handoffAudit: handoffAudit as Prisma.InputJsonValue,
          whatsappKit: whatsappKit as Prisma.InputJsonValue,
          complianceScore: {
            create: {
              score: 86,
              notes:
                'Categoria: NEGOTIATION\n\nResumo: Reunião de negociação com Roberto (TechNova Logística). Cliente quantificou perda de 5h/semana por vendedor atualizando CRM, levantou objeção de orçamento anual e concordou em avançar com proposta trimestral e call de fechamento com Compras na segunda às 10h.\n\nPalavras-chave: Pipedrive, ROI, orçamento trimestral, go-live, Compras',
            },
          },
          actionItems: {
            create: [
              {
                type: ActionItemType.TASK,
                description:
                  'Enviar proposta revisada com pagamento trimestral até quinta-feira às 14h',
                timestampSeconds: 143,
              },
              {
                type: ActionItemType.OBJECTION,
                description:
                  'Valor anual acima do orçamento do trimestre atual',
                timestampSeconds: 49,
              },
            ],
          },
        },
      });

      // Chunks para busca SQL / memória da conta
      await tx.meetingTranscriptChunk.createMany({
        data: [
          {
            id: randomUUID(),
            organizationId: params.organizationId,
            prospectAccountId: account.id,
            meetingId,
            segmentStartId: 'S001',
            segmentEndId: 'S005',
            startSeconds: 0,
            content: transcriptSegments
              .slice(0, 5)
              .map((s) => `[${s.speaker}] ${s.text}`)
              .join(' '),
          },
          {
            id: randomUUID(),
            organizationId: params.organizationId,
            prospectAccountId: account.id,
            meetingId,
            segmentStartId: 'S006',
            segmentEndId: 'S010',
            startSeconds: 87,
            content: transcriptSegments
              .slice(5)
              .map((s) => `[${s.speaker}] ${s.text}`)
              .join(' '),
          },
        ],
      });

      // 3 ações propostas prontas para aprovação 1-toque
      const demoActions = [
        {
          idempotencyKey: `demo:${meetingId}:crm_note`,
          type: ProposedActionType.CRM_CREATE_NOTE,
          isReversible: true,
          title: 'Registrar nota executiva da call TechNova Logística no CRM',
          rationale:
            'Inclui 2 promessas verificadas na transcrição [S007, S009] e saúde do deal HOT (78%).',
          payload: {
            content:
              'TechNova Logística — Deal Quente (78%). Promessa verificada [S007]: Integração Pipedrive em 10 dias úteis. Próximo passo [S009]: proposta trimestral quinta 14h + call segunda 10h com Camila (Compras).',
          },
        },
        {
          idempotencyKey: `demo:${meetingId}:crm_task:0`,
          type: ProposedActionType.CRM_CREATE_TASK,
          isReversible: true,
          title:
            'Criar tarefa: Enviar proposta trimestral até quinta-feira às 14h',
          rationale:
            'Próximo passo datado assumido pelo vendedor em S009 (mantém SLA < 1h).',
          payload: {
            subject: 'Enviar proposta trimestral — TechNova Logística',
            note: 'Alinhar aprovação com Roberto e Camila (Compras) antes da call de segunda 10h.',
            dueDate: new Date(Date.now() + 2 * 86_400_000)
              .toISOString()
              .slice(0, 10),
            activityType: 'task',
          },
        },
        {
          idempotencyKey: `demo:${meetingId}:followup_email_draft`,
          type: ProposedActionType.FOLLOWUP_EMAIL_DRAFT,
          isReversible: false,
          title: 'Confirmar rascunho de follow-up pós-call (TechNova)',
          rationale:
            'Rascunho ancorado nos compromissos reais combinados com Roberto.',
          payload: {
            subject: 'Próximos passos — TechNova Logística + Pipedrive',
            body: whatsappKit.immediateFollowUp,
          },
        },
      ];

      for (const act of demoActions) {
        const createdAct = await tx.proposedAction.create({
          data: {
            organizationId: params.organizationId,
            meetingId,
            userId: params.userId,
            type: act.type,
            status: ProposedActionStatus.PROPOSED,
            isReversible: act.isReversible,
            title: act.title,
            rationale: act.rationale,
            payload: act.payload as Prisma.InputJsonValue,
            idempotencyKey: act.idempotencyKey,
          },
        });
        await tx.actionAuditLog.create({
          data: {
            organizationId: params.organizationId,
            actionId: createdAct.id,
            fromStatus: null,
            toStatus: ProposedActionStatus.PROPOSED,
            actorType: 'SYSTEM',
            details: { demoSeed: true } as Prisma.InputJsonValue,
          },
        });
      }

      // 1 Briefing Pré-Call pronto para a call de segunda às 10h
      const briefing = await tx.preCallBriefing.create({
        data: {
          organizationId: params.organizationId,
          prospectAccountId: account.id,
          userId: params.userId,
          calendarEventId: `demo_briefing:${account.id}`,
          scheduledFor: new Date(Date.now() + 3 * 86_400_000),
          summary: {
            headline:
              'Briefing Pré-Call — Fechamento TechNova Logística (com Camila de Compras)',
            accountContext:
              '1 reunião analisada com TechNova Logística (technova.com.br). Deal Quente (78%), 2 promessas verificadas e 1 objeção de orçamento contornada com opção trimestral.',
            verifiedPromises: [
              {
                text: 'Integração nativa com o Pipedrive rodando em até 10 dias úteis após assinatura',
                verbatimQuote:
                  'Eu garanto a integração nativa com o Pipedrive rodando em até 10 dias úteis após a assinatura',
                meetingId,
                meetingDate: now.toISOString(),
                timestampSeconds: 105,
              },
              {
                text: 'Envio da proposta revisada com pagamento trimestral até quinta-feira às 14h',
                verbatimQuote:
                  'Envio a proposta trimestral até quinta-feira às 14h',
                meetingId,
                meetingDate: now.toISOString(),
                timestampSeconds: 143,
              },
            ],
            openObjections: [
              {
                text: 'Valor anual de R$ 48.000 acima do orçamento deste trimestre',
                severity: 'HIGH',
                meetingId,
              },
            ],
            pendingActions: [],
            semanticHighlights: [
              {
                content:
                  '[Speaker 1] Hoje nosso maior gargalo na TechNova é que os vendedores esquecem de atualizar o Pipedrive depois das ligações (5h/semana perdidas).',
                meetingId,
                startSeconds: 15,
              },
            ],
            suggestedQuestions: [
              'Camila, com a condição trimestral, o investimento encaixa na alçada do trimestre atual?',
              'Quem será o administrador do Pipedrive para fazermos o OAuth no Dia 1 e cumprir o prazo de 10 dias úteis?',
              'Quais 3 vendedores participarão do piloto na primeira semana?',
            ],
            watchOuts: [
              'Promessa verificada [S007]: go-live Pipedrive em 10 dias úteis — alinhe dependência de acesso OAuth.',
              'Confirme se a proposta trimestral já foi revisada antes da reunião.',
            ],
          } as Prisma.InputJsonValue,
        },
      });

      return {
        alreadyExisted: false,
        meetingId,
        prospectAccountId: account.id,
        briefingId: briefing.id,
      };
    });

    this.logger.log(
      `[TrialDemoSeeder] Demo pré-carregada criada para orgId=${params.organizationId} meetingId=${result.meetingId}`,
    );
    return result;
  }
}
