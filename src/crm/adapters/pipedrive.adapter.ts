import { CrmProvider, ProposedActionType } from '@prisma/client';
import {
  type CrmAdapter,
  type CrmDealSummary,
  type CrmExecutionContext,
  CrmRateLimitError,
  type CrmStageOption,
} from './crm-adapter.interface.js';

export type CrmFetchFn = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

interface PipedriveApiEnvelope<T> {
  success?: boolean;
  data?: T;
  error?: string;
}

interface PipedriveDealRaw {
  id: number | string;
  title?: string;
  org_name?: string | null;
  organization?: { name?: string | null } | null;
  person_name?: string | null;
  person?: {
    name?: string | null;
    email?: Array<{ value?: string }> | string | null;
  } | null;
  person_id?: {
    name?: string | null;
    email?: Array<{ value?: string }> | null;
  } | null;
  stage_id?: number | string | null;
  value?: number | null;
  currency?: string | null;
  status?: string | null;
}

interface PipedriveSearchItemRaw {
  item?: {
    id?: number | string;
    title?: string;
    organization?: { name?: string | null } | null;
    person?: { name?: string | null } | null;
    stage?: { id?: number | string | null; name?: string | null } | null;
    value?: number | null;
    currency?: string | null;
    status?: string | null;
  };
}

interface PipedriveStageRaw {
  id: number | string;
  name?: string;
  pipeline_name?: string | null;
  order_nr?: number;
}

const DEFAULT_TIMEOUT_MS = 12_000;

function normalizeBaseUrl(apiDomain: string): string {
  const trimmed = apiDomain.trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

function parseRetryAfter(headerValue: string | null): number {
  if (!headerValue) return 60;
  const asSeconds = Number.parseInt(headerValue, 10);
  if (Number.isFinite(asSeconds) && asSeconds > 0) {
    return Math.min(3600, asSeconds);
  }
  const asDate = Date.parse(headerValue);
  if (!Number.isNaN(asDate)) {
    const diffSec = Math.ceil((asDate - Date.now()) / 1000);
    return Math.max(5, Math.min(3600, diffSec));
  }
  return 60;
}

function extractPersonEmail(raw: PipedriveDealRaw): string | null {
  const personObj = raw.person ?? raw.person_id;
  if (!personObj) return null;
  if (typeof personObj.email === 'string') return personObj.email;
  if (Array.isArray(personObj.email)) {
    const first = personObj.email.find((item) => Boolean(item?.value));
    return first?.value ?? null;
  }
  return null;
}

export class PipedriveAdapter implements CrmAdapter {
  readonly provider = CrmProvider.PIPEDRIVE;
  private readonly fetchFn: CrmFetchFn;
  private readonly timeoutMs: number;

  constructor(options?: { fetchFn?: CrmFetchFn; timeoutMs?: number }) {
    this.fetchFn = options?.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private async request<T>(
    ctx: CrmExecutionContext,
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<PipedriveApiEnvelope<T>> {
    const base = normalizeBaseUrl(ctx.apiDomain || 'https://api.pipedrive.com');
    const url = `${base}${path}`;

    const res = await this.fetchFn(url, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${ctx.accessToken}`,
        Accept: 'application/json',
        ...(init.body !== undefined
          ? { 'Content-Type': 'application/json' }
          : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (res.status === 429) {
      const retryAfterSeconds = parseRetryAfter(res.headers.get('retry-after'));
      throw new CrmRateLimitError(retryAfterSeconds);
    }

    const text = await res.text();
    let parsed: PipedriveApiEnvelope<T> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as PipedriveApiEnvelope<T>;
      } catch {
        parsed = { error: text.slice(0, 200) };
      }
    }

    if (!res.ok || parsed.success === false) {
      const detail =
        parsed.error || `HTTP ${res.status} ${res.statusText}`.trim();
      throw new Error(`Pipedrive API erro (${res.status}): ${detail}`);
    }

    return parsed;
  }

  async searchDeals(
    ctx: CrmExecutionContext,
    query: { search?: string; email?: string; domain?: string; limit?: number },
  ): Promise<CrmDealSummary[]> {
    const limit = Math.min(25, Math.max(1, query.limit ?? 10));
    const term = (query.search || query.email || query.domain || '').trim();

    if (term.length >= 2) {
      const params = new URLSearchParams({
        term,
        status: 'open',
        limit: String(limit),
      });
      const res = await this.request<{ items?: PipedriveSearchItemRaw[] }>(
        ctx,
        `/v1/deals/search?${params.toString()}`,
      );
      const items = res.data?.items ?? [];
      return items
        .filter((entry) => entry.item?.id !== undefined)
        .map((entry) => {
          const item = entry.item!;
          return {
            id: String(item.id),
            title: item.title || `Deal #${item.id}`,
            organizationName: item.organization?.name ?? null,
            personName: item.person?.name ?? null,
            personEmail: query.email ?? null,
            stageId:
              item.stage?.id !== undefined && item.stage?.id !== null
                ? String(item.stage.id)
                : null,
            stageName: item.stage?.name ?? null,
            value: typeof item.value === 'number' ? item.value : null,
            currency: item.currency ?? null,
            status: item.status ?? 'open',
          };
        });
    }

    const params = new URLSearchParams({
      status: 'open',
      limit: String(limit),
    });
    const res = await this.request<PipedriveDealRaw[]>(
      ctx,
      `/v1/deals?${params.toString()}`,
    );
    const deals = Array.isArray(res.data) ? res.data : [];
    return deals.map((deal) => ({
      id: String(deal.id),
      title: deal.title || `Deal #${deal.id}`,
      organizationName: deal.org_name ?? deal.organization?.name ?? null,
      personName: deal.person_name ?? deal.person?.name ?? null,
      personEmail: extractPersonEmail(deal),
      stageId:
        deal.stage_id !== undefined && deal.stage_id !== null
          ? String(deal.stage_id)
          : null,
      stageName: null,
      value: typeof deal.value === 'number' ? deal.value : null,
      currency: deal.currency ?? null,
      status: deal.status ?? 'open',
    }));
  }

  async getPipelinesAndStages(
    ctx: CrmExecutionContext,
  ): Promise<CrmStageOption[]> {
    const res = await this.request<PipedriveStageRaw[]>(ctx, '/v1/stages');
    const stages = Array.isArray(res.data) ? res.data : [];
    return stages.map((stage, index) => ({
      id: String(stage.id),
      name: stage.name || `Etapa ${stage.id}`,
      pipelineName: stage.pipeline_name ?? null,
      orderNr: typeof stage.order_nr === 'number' ? stage.order_nr : index,
    }));
  }

  async createNote(
    ctx: CrmExecutionContext,
    input: { dealId: string; content: string },
  ): Promise<{ externalResourceId: string; raw?: unknown }> {
    const dealNumericId = Number(input.dealId);
    const res = await this.request<{ id: number | string }>(ctx, '/v1/notes', {
      method: 'POST',
      body: {
        deal_id: Number.isFinite(dealNumericId) ? dealNumericId : input.dealId,
        content: input.content,
      },
    });
    const createdId = res.data?.id;
    if (createdId === undefined || createdId === null) {
      throw new Error('Pipedrive não retornou o ID da nota criada.');
    }
    return {
      externalResourceId: String(createdId),
      raw: res.data,
    };
  }

  async createTask(
    ctx: CrmExecutionContext,
    input: {
      dealId: string;
      subject: string;
      note?: string;
      dueDate?: string;
      type?: string;
    },
  ): Promise<{ externalResourceId: string; raw?: unknown }> {
    const dealNumericId = Number(input.dealId);
    const res = await this.request<{ id: number | string }>(
      ctx,
      '/v1/activities',
      {
        method: 'POST',
        body: {
          deal_id: Number.isFinite(dealNumericId)
            ? dealNumericId
            : input.dealId,
          subject: input.subject,
          ...(input.note ? { note: input.note } : {}),
          ...(input.dueDate ? { due_date: input.dueDate } : {}),
          type: input.type || 'task',
        },
      },
    );
    const createdId = res.data?.id;
    if (createdId === undefined || createdId === null) {
      throw new Error('Pipedrive não retornou o ID da atividade criada.');
    }
    return {
      externalResourceId: String(createdId),
      raw: res.data,
    };
  }

  async updateDeal(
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
  }> {
    // 1. Captura snapshot anterior para suportar Undo real
    const before = await this.request<Record<string, unknown>>(
      ctx,
      `/v1/deals/${encodeURIComponent(input.dealId)}`,
    );
    const currentDeal = before.data ?? {};
    const previousState: Record<string, unknown> = {};

    const patchBody: Record<string, unknown> = {};
    if (input.stageId !== undefined) {
      const stageNum = Number(input.stageId);
      patchBody.stage_id = Number.isFinite(stageNum) ? stageNum : input.stageId;
      previousState.stage_id = currentDeal.stage_id ?? null;
    }
    if (input.value !== undefined) {
      patchBody.value = input.value;
      previousState.value = currentDeal.value ?? null;
    }
    if (input.customFields) {
      for (const [k, v] of Object.entries(input.customFields)) {
        patchBody[k] = v;
        previousState[k] = currentDeal[k] ?? null;
      }
    }

    const updated = await this.request<Record<string, unknown>>(
      ctx,
      `/v1/deals/${encodeURIComponent(input.dealId)}`,
      {
        method: 'PUT',
        body: patchBody,
      },
    );

    return {
      externalResourceId: String(input.dealId),
      previousState,
      raw: updated.data,
    };
  }

  async rollbackAction(
    ctx: CrmExecutionContext,
    input: {
      actionType: ProposedActionType;
      externalResourceId: string;
      targetDealId?: string | null;
      previousState?: Record<string, unknown> | null;
    },
  ): Promise<{ rolledBack: boolean }> {
    switch (input.actionType) {
      case ProposedActionType.CRM_CREATE_NOTE:
        await this.request(
          ctx,
          `/v1/notes/${encodeURIComponent(input.externalResourceId)}`,
          { method: 'DELETE' },
        );
        return { rolledBack: true };

      case ProposedActionType.CRM_CREATE_TASK:
      case ProposedActionType.NEXT_MEETING_TASK:
        await this.request(
          ctx,
          `/v1/activities/${encodeURIComponent(input.externalResourceId)}`,
          { method: 'DELETE' },
        );
        return { rolledBack: true };

      case ProposedActionType.CRM_UPDATE_DEAL: {
        const dealId = input.targetDealId || input.externalResourceId;
        if (!input.previousState || Object.keys(input.previousState).length === 0) {
          throw new Error(
            'Snapshot anterior indisponível para reverter a atualização do negócio.',
          );
        }
        await this.request(
          ctx,
          `/v1/deals/${encodeURIComponent(dealId)}`,
          {
            method: 'PUT',
            body: input.previousState,
          },
        );
        return { rolledBack: true };
      }

      default:
        throw new Error(
          `Ação ${input.actionType} não suporta rollback no Pipedrive.`,
        );
    }
  }
}
