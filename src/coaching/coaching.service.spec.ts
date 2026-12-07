import {
  BadRequestException,
  type ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { MeetingStatus, UserRole } from '@prisma/client';
import { vi } from 'vitest';
import { RolesGuard } from '../auth/roles.guard.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CoachingController } from './coaching.controller.js';
import { CoachingService } from './coaching.service.js';

const ORG_A = '00000000-0000-4000-8000-000000000001';
const PLAYBOOK_ID = '55555555-5555-4555-8555-555555555555';

describe('CoachingService & CoachingController (Multi-Tenant + RBAC)', () => {
  const fixedNow = new Date('2026-12-07T12:00:00Z');

  const createService = (rows: unknown[] = []) => {
    const findManyMock = vi.fn().mockResolvedValue(rows);
    const prisma = {
      meeting: {
        findMany: findManyMock,
      },
    } as unknown as PrismaService;
    const service = new CoachingService(prisma);
    return { service, findManyMock };
  };

  it('filtra estritamente por organizationId, status COMPLETED e playbookId opcional', async () => {
    const { service, findManyMock } = createService([]);

    const res = await service.getOverview(ORG_A, {
      days: 30,
      playbookId: PLAYBOOK_ID,
      now: fixedNow,
    });

    expect(res.kpis.totalMeetings).toBe(0);
    expect(res.kpis.topPerformer).toBeNull();
    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: ORG_A,
          status: MeetingStatus.COMPLETED,
          playbookId: PLAYBOOK_ID,
        }),
      }),
    );
  });

  it('rejeita days fora de [7, 30, 90] com BadRequestException', async () => {
    const { service } = createService([]);
    await expect(
      service.getOverview(ORG_A, { days: 15, now: fixedNow }),
    ).rejects.toThrow(BadRequestException);
  });

  it('calcula ranking de vendedores, delta vs período anterior, evolução semanal, top objeções e gargalos de scorecard', async () => {
    const mockRows = [
      // Período anterior (há 40 dias) — Ana teve média 70
      {
        id: 'm-prev-1',
        title: 'Call Antiga Ana',
        userId: 'u-ana',
        createdAt: new Date('2026-10-28T10:00:00Z'),
        user: { id: 'u-ana', name: 'Ana Silva', email: 'ana@orga.com' },
        complianceScore: { score: '70.00' },
        scorecardResults: null,
        objections: null,
      },
      // Período atual — Semana 1 (23/11) — Ana 90
      {
        id: 'm-cur-1',
        title: 'Discovery Acme',
        userId: 'u-ana',
        createdAt: new Date('2026-11-24T14:00:00Z'),
        user: { id: 'u-ana', name: 'Ana Silva', email: 'ana@orga.com' },
        complianceScore: { score: '90.00' },
        scorecardResults: [
          {
            criterionId: 'c1',
            title: 'Orçamento',
            weight: 5,
            met: true,
            score: 95,
          },
          {
            criterionId: 'c2',
            title: 'Implicação',
            weight: 4,
            met: false,
            score: 45,
          },
        ],
        objections: [
          {
            category: 'Preço / Orçamento',
            objection: 'Está acima do orçamento atual.',
            timestampSeconds: 125,
            severity: 'HIGH',
          },
        ],
      },
      // Período atual — Semana 2 (30/11) — Bruno 60
      {
        id: 'm-cur-2',
        title: 'Demo Beta',
        userId: 'u-bruno',
        createdAt: new Date('2026-12-02T16:00:00Z'),
        user: { id: 'u-bruno', name: 'Bruno Lima', email: 'bruno@orga.com' },
        complianceScore: { score: '60.00' },
        scorecardResults: [
          {
            criterionId: 'c1',
            title: 'Orçamento',
            weight: 5,
            met: false,
            score: 40,
          },
          {
            criterionId: 'c2',
            title: 'Implicação',
            weight: 4,
            met: false,
            score: 35,
          },
        ],
        objections: [
          {
            category: 'Preço / Orçamento',
            objection: 'Precisamos de desconto de 20%.',
            timestampSeconds: 210,
            severity: 'MEDIUM',
          },
          {
            category: 'Timing / Prioridade',
            objection: 'Só conseguimos avaliar no Q2.',
            timestampSeconds: 315,
            severity: 'LOW',
          },
        ],
      },
    ];

    const { service } = createService(mockRows);
    const overview = await service.getOverview(ORG_A, {
      days: 30,
      now: fixedNow,
    });

    // KPIs: média atual = (90+60)/2 = 75, anterior = 70 -> delta = +5
    expect(overview.kpis.totalMeetings).toBe(2);
    expect(overview.kpis.avgComplianceScore).toBe(75);
    expect(overview.kpis.avgScoreDelta).toBe(5);
    expect(overview.kpis.totalObjections).toBe(3);
    expect(overview.kpis.topPerformer).toEqual({
      userId: 'u-ana',
      name: 'Ana Silva',
      avgScore: 90,
      meetingsCount: 1,
    });

    // Ranking ordenado por avgScore desc
    expect(overview.sellerRanking).toHaveLength(2);
    expect(overview.sellerRanking[0]).toMatchObject({
      userId: 'u-ana',
      avgScore: 90,
      previousAvgScore: 70,
      trendDelta: 20,
      weakestCriterion: 'Implicação',
    });
    expect(overview.sellerRanking[1]).toMatchObject({
      userId: 'u-bruno',
      avgScore: 60,
      previousAvgScore: null,
      trendDelta: null,
      objectionsCount: 2,
      weakestCriterion: 'Implicação',
    });

    // Evolução semanal (2 semanas distintas em ordem cronológica)
    expect(overview.weeklyEvolution).toEqual([
      {
        weekStart: '2026-11-23',
        weekLabel: '23/11',
        avgScore: 90,
        meetingsCount: 1,
      },
      {
        weekStart: '2026-11-30',
        weekLabel: '30/11',
        avgScore: 60,
        meetingsCount: 1,
      },
    ]);

    // Top objeções
    expect(overview.topObjections[0]).toEqual({
      category: 'Preço / Orçamento',
      count: 2,
      percentage: 66.7,
      sampleMeetingId: 'm-cur-1',
      sampleMeetingTitle: 'Discovery Acme',
      sampleTimestampSeconds: 125,
    });
    expect(overview.topObjections[1].category).toBe('Timing / Prioridade');

    // Gargalos do scorecard: Implicação falhou 2/2 (100%), Orçamento falhou 1/2 (50%)
    expect(overview.scorecardGaps[0]).toEqual({
      criterionTitle: 'Implicação',
      missRate: 100,
      avgScore: 40,
      evaluatedCount: 2,
    });
    expect(overview.scorecardGaps[1]).toEqual({
      criterionTitle: 'Orçamento',
      missRate: 50,
      avgScore: 67.5,
      evaluatedCount: 2,
    });
  });

  it('RBAC: RolesGuard bloqueia SELLER com 403 Forbidden e permite MANAGER no CoachingController', () => {
    const reflector = new Reflector();
    const guard = new RolesGuard(reflector);
    const handler = Object.getOwnPropertyDescriptor(
      CoachingController.prototype,
      'getOverview',
    )?.value as object;

    const buildContext = (role: UserRole): ExecutionContext =>
      ({
        getHandler: () => handler,
        getClass: () => CoachingController,
        switchToHttp: () => ({
          getRequest: () => ({ user: { id: 'u1', organizationId: ORG_A, role } }),
        }),
      }) as unknown as ExecutionContext;

    expect(guard.canActivate(buildContext(UserRole.MANAGER))).toBe(true);
    expect(() => guard.canActivate(buildContext(UserRole.SELLER))).toThrow(
      ForbiddenException,
    );
  });
});
