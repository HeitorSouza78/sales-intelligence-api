import { CrmProvider, ProposedActionType } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  type CrmExecutionContext,
  CrmRateLimitError,
} from './adapters/crm-adapter.interface.js';
import { PipedriveAdapter } from './adapters/pipedrive.adapter.js';

const CTX: CrmExecutionContext = {
  connectionId: 'conn-1',
  organizationId: 'org-1',
  provider: CrmProvider.PIPEDRIVE,
  accessToken: 'pd-access-token',
  apiDomain: 'https://acme.pipedrive.com',
  dryRun: false,
};

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('PipedriveAdapter (Fase 15)', () => {
  it('busca negócios via GET /v1/deals/search e normaliza resultado', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        success: true,
        data: {
          items: [
            {
              item: {
                id: 42,
                title: 'Contrato Anual — Acme Brasil',
                organization: { name: 'Acme Brasil' },
                person: { name: 'Carlos Silva' },
                stage: { id: 3, name: 'Proposta' },
                value: 35000,
                currency: 'BRL',
                status: 'open',
              },
            },
          ],
        },
      }),
    );

    const adapter = new PipedriveAdapter({ fetchFn: fetchMock });
    const deals = await adapter.searchDeals(CTX, { search: 'Acme', limit: 5 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      'https://acme.pipedrive.com/v1/deals/search?',
    );
    expect(deals).toHaveLength(1);
    expect(deals[0]).toMatchObject({
      id: '42',
      title: 'Contrato Anual — Acme Brasil',
      organizationName: 'Acme Brasil',
      stageId: '3',
      value: 35000,
    });
  });

  it('cria nota (POST /v1/notes) e tarefa (POST /v1/activities)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { id: 9001 } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { id: 7002 } }));

    const adapter = new PipedriveAdapter({ fetchFn: fetchMock });

    const note = await adapter.createNote(CTX, {
      dealId: '42',
      content: 'Resumo executivo da call',
    });
    expect(note.externalResourceId).toBe('9001');

    const task = await adapter.createTask(CTX, {
      dealId: '42',
      subject: 'Enviar minuta contratual',
      dueDate: '2026-12-20',
    });
    expect(task.externalResourceId).toBe('7002');
  });

  it('captura snapshot previousState antes do PUT /v1/deals/{id} e restaura no rollbackAction', async () => {
    const fetchMock = vi
      .fn()
      // GET /v1/deals/42 (snapshot)
      .mockResolvedValueOnce(
        jsonResponse({ success: true, data: { id: 42, stage_id: 2, value: 30000 } }),
      )
      // PUT /v1/deals/42 (update)
      .mockResolvedValueOnce(
        jsonResponse({ success: true, data: { id: 42, stage_id: 4, value: 30000 } }),
      )
      // PUT /v1/deals/42 (rollback)
      .mockResolvedValueOnce(
        jsonResponse({ success: true, data: { id: 42, stage_id: 2, value: 30000 } }),
      )
      // DELETE /v1/notes/9001 (rollback note)
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { id: 9001 } }));

    const adapter = new PipedriveAdapter({ fetchFn: fetchMock });

    const updated = await adapter.updateDeal(CTX, {
      dealId: '42',
      stageId: '4',
    });

    expect(updated.previousState).toEqual({ stage_id: 2 });

    const rolledDeal = await adapter.rollbackAction(CTX, {
      actionType: ProposedActionType.CRM_UPDATE_DEAL,
      externalResourceId: '42',
      targetDealId: '42',
      previousState: updated.previousState,
    });
    expect(rolledDeal.rolledBack).toBe(true);

    const rolledNote = await adapter.rollbackAction(CTX, {
      actionType: ProposedActionType.CRM_CREATE_NOTE,
      externalResourceId: '9001',
    });
    expect(rolledNote.rolledBack).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('lança CrmRateLimitError respeitando header Retry-After em HTTP 429', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({ success: false, error: 'Too many requests' }, 429, {
        'Retry-After': '45',
      }),
    );

    const adapter = new PipedriveAdapter({ fetchFn: fetchMock });

    await expect(
      adapter.createNote(CTX, { dealId: '42', content: 'Teste' }),
    ).rejects.toMatchObject({
      name: 'CrmRateLimitError',
      retryAfterSeconds: 45,
    });

    const err = await adapter
      .createNote(CTX, { dealId: '42', content: 'Teste' })
      .catch((e) => e);
    expect(err instanceof CrmRateLimitError || err instanceof Error).toBe(true);
  });
});
