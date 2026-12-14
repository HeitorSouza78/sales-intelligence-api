import { randomUUID } from 'node:crypto';
import { CrmProvider, ProposedActionType } from '@prisma/client';
import type {
  CrmAdapter,
  CrmDealSummary,
  CrmExecutionContext,
  CrmStageOption,
} from './crm-adapter.interface.js';

const MOCK_STAGES: CrmStageOption[] = [
  { id: 'stage-1', name: 'Qualificação', pipelineName: 'Funil B2B Brasil', orderNr: 1 },
  { id: 'stage-2', name: 'Diagnóstico', pipelineName: 'Funil B2B Brasil', orderNr: 2 },
  { id: 'stage-3', name: 'Proposta Enviada', pipelineName: 'Funil B2B Brasil', orderNr: 3 },
  { id: 'stage-4', name: 'Negociação', pipelineName: 'Funil B2B Brasil', orderNr: 4 },
  { id: 'stage-5', name: 'Fechamento', pipelineName: 'Funil B2B Brasil', orderNr: 5 },
];

const MOCK_DEALS: CrmDealSummary[] = [
  {
    id: 'deal-101',
    title: 'Expansão Enterprise — Acme Brasil',
    organizationName: 'Acme Brasil Ltda',
    personName: 'Carlos Eduardo',
    personEmail: 'carlos@acmebrasil.com.br',
    stageId: 'stage-3',
    stageName: 'Proposta Enviada',
    value: 48000,
    currency: 'BRL',
    status: 'open',
  },
  {
    id: 'deal-102',
    title: 'Renovação Anual — NovaTech Soluções',
    organizationName: 'NovaTech Soluções',
    personName: 'Ana Paula Ferreira',
    personEmail: 'ana@novatech.io',
    stageId: 'stage-4',
    stageName: 'Negociação',
    value: 29500,
    currency: 'BRL',
    status: 'open',
  },
  {
    id: 'deal-103',
    title: 'Licenças Equipe Comercial — Veloce Logística',
    organizationName: 'Veloce Logística S.A.',
    personName: 'Marcos Vinícius',
    personEmail: 'marcos@velocelog.com.br',
    stageId: 'stage-2',
    stageName: 'Diagnóstico',
    value: 19800,
    currency: 'BRL',
    status: 'open',
  },
  {
    id: 'deal-104',
    title: 'Implantação CRM & IA — Horizonte Saúde',
    organizationName: 'Horizonte Saúde',
    personName: 'Juliana Mendes',
    personEmail: 'julia@horizontesaude.com.br',
    stageId: 'stage-1',
    stageName: 'Qualificação',
    value: 64000,
    currency: 'BRL',
    status: 'open',
  },
];

export class MockCrmAdapter implements CrmAdapter {
  readonly provider = CrmProvider.MOCK;

  async searchDeals(
    _ctx: CrmExecutionContext,
    query: { search?: string; email?: string; domain?: string; limit?: number },
  ): Promise<CrmDealSummary[]> {
    const limit = Math.min(25, Math.max(1, query.limit ?? 10));
    const needle = (query.search || query.email || query.domain || '')
      .trim()
      .toLowerCase();

    if (!needle) {
      return MOCK_DEALS.slice(0, limit);
    }

    return MOCK_DEALS.filter((deal) => {
      const haystack = [
        deal.title,
        deal.organizationName ?? '',
        deal.personName ?? '',
        deal.personEmail ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(needle);
    }).slice(0, limit);
  }

  async getPipelinesAndStages(): Promise<CrmStageOption[]> {
    return MOCK_STAGES;
  }

  async createNote(
    _ctx: CrmExecutionContext,
    input: { dealId: string; content: string },
  ): Promise<{ externalResourceId: string; raw?: unknown }> {
    const id = `mock_note_${randomUUID().slice(0, 8)}`;
    return {
      externalResourceId: id,
      raw: { id, dealId: input.dealId, length: input.content.length },
    };
  }

  async createTask(
    _ctx: CrmExecutionContext,
    input: {
      dealId: string;
      subject: string;
      note?: string;
      dueDate?: string;
      type?: string;
    },
  ): Promise<{ externalResourceId: string; raw?: unknown }> {
    const id = `mock_task_${randomUUID().slice(0, 8)}`;
    return {
      externalResourceId: id,
      raw: { id, dealId: input.dealId, subject: input.subject },
    };
  }

  async updateDeal(
    _ctx: CrmExecutionContext,
    input: {
      dealId: string;
      stageId?: string;
      value?: number;
      customFields?: Record<string, unknown>;
    },
  ): Promise<{
    externalResourceId: string;
    previousState: Record<string, unknown>;
    raw?: unknown;
  }> {
    const existing = MOCK_DEALS.find((d) => d.id === input.dealId);
    const previousState: Record<string, unknown> = {
      stage_id: existing?.stageId ?? 'stage-2',
      ...(input.value !== undefined ? { value: existing?.value ?? 0 } : {}),
    };
    return {
      externalResourceId: input.dealId,
      previousState,
      raw: {
        dealId: input.dealId,
        newStageId: input.stageId ?? existing?.stageId ?? 'stage-2',
      },
    };
  }

  async rollbackAction(
    _ctx: CrmExecutionContext,
    input: {
      actionType: ProposedActionType;
      externalResourceId: string;
      targetDealId?: string | null;
      previousState?: Record<string, unknown> | null;
    },
  ): Promise<{ rolledBack: boolean }> {
    if (
      input.actionType === ProposedActionType.FOLLOWUP_EMAIL_DRAFT
    ) {
      throw new Error('Rascunho de e-mail não suporta rollback.');
    }
    return { rolledBack: true };
  }
}
