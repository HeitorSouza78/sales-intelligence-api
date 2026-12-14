import { CrmProvider, ProposedActionType } from '@prisma/client';

export interface CrmFieldMapping {
  hotStageId?: string | null;
  warmStageId?: string | null;
  atRiskStageId?: string | null;
  defaultActivityType?: string | null;
  autoSyncScorecard?: boolean;
}

export interface CrmExecutionContext {
  connectionId: string;
  organizationId: string;
  provider: CrmProvider;
  accessToken: string;
  apiDomain: string;
  dryRun: boolean;
}

export interface CrmDealSummary {
  id: string;
  title: string;
  organizationName: string | null;
  personName: string | null;
  personEmail: string | null;
  stageId: string | null;
  stageName: string | null;
  value: number | null;
  currency: string | null;
  status: string;
}

export interface CrmStageOption {
  id: string;
  name: string;
  pipelineName: string | null;
  orderNr: number;
}

export class CrmRateLimitError extends Error {
  constructor(
    public readonly retryAfterSeconds: number,
    message = `Rate limit atingido no CRM. Aguarde ${retryAfterSeconds}s.`,
  ) {
    super(message);
    this.name = 'CrmRateLimitError';
  }
}

export interface CrmAdapter {
  readonly provider: CrmProvider;

  searchDeals(
    ctx: CrmExecutionContext,
    query: { search?: string; email?: string; domain?: string; limit?: number },
  ): Promise<CrmDealSummary[]>;

  getPipelinesAndStages(ctx: CrmExecutionContext): Promise<CrmStageOption[]>;

  createNote(
    ctx: CrmExecutionContext,
    input: { dealId: string; content: string },
  ): Promise<{ externalResourceId: string; raw?: unknown }>;

  createTask(
    ctx: CrmExecutionContext,
    input: {
      dealId: string;
      subject: string;
      note?: string;
      dueDate?: string;
      type?: string;
    },
  ): Promise<{ externalResourceId: string; raw?: unknown }>;

  updateDeal(
    ctx: CrmExecutionContext,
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
  }>;

  rollbackAction(
    ctx: CrmExecutionContext,
    input: {
      actionType: ProposedActionType;
      externalResourceId: string;
      targetDealId?: string | null;
      previousState?: Record<string, unknown> | null;
    },
  ): Promise<{ rolledBack: boolean }>;
}
