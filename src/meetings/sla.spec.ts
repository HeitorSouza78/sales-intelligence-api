import { ConfigService } from '@nestjs/config';
import {
  MeetingStatus,
  ProposedActionStatus,
  ProposedActionType,
  UserRole,
} from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { MeetingsGateway } from './meetings.gateway.js';
import { MeetingsService } from './meetings.service.js';

const MANAGER_A: AuthenticatedUser = {
  id: '00000000-0000-4000-8000-000000000001',
  role: UserRole.MANAGER,
  organizationId: 'org-a',
};

const SELLER_A: AuthenticatedUser = {
  id: '00000000-0000-4000-8000-000000000002',
  role: UserRole.SELLER,
  organizationId: 'org-a',
};

describe('MeetingsService.getSlaOverview (Fase 17 — Métrica Norte)', () => {
  it('classifica MET, AT_RISK e BREACHED corretamente, exclui isDemo=true e respeita RBAC', async () => {
    const now = Date.now();
    const findManyMock = vi.fn().mockResolvedValue([
      // 1. MET: próximo passo datado + ação aprovada em 15 min
      {
        id: 'm-met',
        title: 'Call Fechamento Acme',
        userId: MANAGER_A.id,
        analyzedAt: new Date(now - 120 * 60_000),
        updatedAt: new Date(now - 120 * 60_000),
        dealHealth: {
          mutualActionPlan: [{ step: 'Enviar contrato', dueDateText: 'sexta' }],
        },
        user: { id: MANAGER_A.id, name: 'Ana Gestora' },
        prospectAccount: { name: 'Acme' },
        proposedActions: [
          {
            id: 'a-1',
            type: ProposedActionType.CRM_CREATE_TASK,
            status: ProposedActionStatus.EXECUTED,
            approvedAt: new Date(now - 105 * 60_000),
          },
        ],
      },
      // 2. AT_RISK: analisada há 20 min, ainda sem aprovação
      {
        id: 'm-risk',
        title: 'Call Discovery NovaTech',
        userId: SELLER_A.id,
        analyzedAt: new Date(now - 20 * 60_000),
        updatedAt: new Date(now - 20 * 60_000),
        dealHealth: {
          mutualActionPlan: [{ step: 'Demo técnica', dueDateText: 'amanhã' }],
        },
        user: { id: SELLER_A.id, name: 'Bruno Vendedor' },
        prospectAccount: { name: 'NovaTech' },
        proposedActions: [
          {
            id: 'a-2',
            type: ProposedActionType.CRM_CREATE_NOTE,
            status: ProposedActionStatus.PROPOSED,
            approvedAt: null,
          },
        ],
      },
      // 3. BREACHED: analisada há 90 min, sem aprovação
      {
        id: 'm-breach',
        title: 'Call Negociação Veloce',
        userId: SELLER_A.id,
        analyzedAt: new Date(now - 90 * 60_000),
        updatedAt: new Date(now - 90 * 60_000),
        dealHealth: null,
        user: { id: SELLER_A.id, name: 'Bruno Vendedor' },
        prospectAccount: null,
        proposedActions: [],
      },
    ]);

    const prismaMock = {
      meeting: { findMany: findManyMock },
    } as unknown as PrismaService;

    const configMock = {
      getOrThrow: vi.fn((k: string) =>
        k === 'S3_BUCKET_NAME' ? 'bucket-test' : 'us-east-2',
      ),
      get: vi.fn(() => undefined),
    } as unknown as ConfigService;

    const service = new MeetingsService(
      prismaMock,
      {} as MeetingsGateway,
      configMock,
    );

    const managerSla = await service.getSlaOverview(MANAGER_A);
    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-a',
          status: MeetingStatus.COMPLETED,
          isDemo: false,
        }),
      }),
    );
    expect(managerSla.totalEvaluated).toBe(3);
    expect(managerSla.metCount).toBe(1);
    expect(managerSla.atRiskCount).toBe(1);
    expect(managerSla.breachedCount).toBe(1);
    expect(managerSla.northStarPct).toBe(33);
    expect(managerSla.pendingAlerts).toHaveLength(2);
    expect(managerSla.bySeller).toHaveLength(2);

    // SELLER filtra por userId e não recebe bySeller
    const sellerSla = await service.getSlaOverview(SELLER_A);
    expect(findManyMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: SELLER_A.id,
          isDemo: false,
        }),
      }),
    );
    expect(sellerSla.bySeller).toBeUndefined();
  });
});
