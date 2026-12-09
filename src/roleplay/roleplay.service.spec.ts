import {
  BedrockRuntimeClient,
  ConverseCommand,
} from '@aws-sdk/client-bedrock-runtime';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Plan,
  RoleplayDifficulty,
  RoleplayStatus,
  UserRole,
} from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { RoleplayService } from './roleplay.service.js';

const ORG_A = '00000000-0000-4000-8000-000000000001';
const ORG_B = '00000000-0000-4000-8000-000000000002';
const MANAGER_A: AuthenticatedUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'gestor@orga.com',
  role: UserRole.MANAGER,
  plan: Plan.BASIC,
  organizationId: ORG_A,
};
const SELLER_A1: AuthenticatedUser = {
  id: '22222222-2222-4222-8222-222222222222',
  email: 'vendedor1@orga.com',
  role: UserRole.SELLER,
  plan: Plan.BASIC,
  organizationId: ORG_A,
};
const SELLER_A2: AuthenticatedUser = {
  id: '33333333-3333-4333-8333-333333333333',
  email: 'vendedor2@orga.com',
  role: UserRole.SELLER,
  plan: Plan.BASIC,
  organizationId: ORG_A,
};
const MANAGER_B: AuthenticatedUser = {
  id: '44444444-4444-4444-8444-444444444444',
  email: 'gestor@orgb.com',
  role: UserRole.MANAGER,
  plan: Plan.BASIC,
  organizationId: ORG_B,
};

const SESSION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEETING_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function createService() {
  const meetingFindManyMock = vi.fn().mockResolvedValue([]);
  const meetingFindFirstMock = vi.fn().mockResolvedValue(null);
  const playbookFindManyMock = vi.fn().mockResolvedValue([]);
  const playbookFindFirstMock = vi.fn().mockResolvedValue(null);
  const userFindFirstMock = vi.fn().mockResolvedValue(null);
  const sessionCreateMock = vi.fn();
  const sessionFindFirstMock = vi.fn();
  const sessionFindManyMock = vi.fn().mockResolvedValue([]);
  const sessionUpdateMock = vi.fn();
  const sessionDeleteMock = vi.fn().mockResolvedValue({});

  const prisma = {
    meeting: {
      findMany: meetingFindManyMock,
      findFirst: meetingFindFirstMock,
    },
    playbook: {
      findMany: playbookFindManyMock,
      findFirst: playbookFindFirstMock,
    },
    user: {
      findFirst: userFindFirstMock,
    },
    roleplaySession: {
      create: sessionCreateMock,
      findFirst: sessionFindFirstMock,
      findMany: sessionFindManyMock,
      update: sessionUpdateMock,
      delete: sessionDeleteMock,
    },
  } as unknown as PrismaService;

  const config = {
    get: vi.fn((key: string) => {
      if (key === 'AWS_REGION') return 'us-east-2';
      if (key === 'BEDROCK_MODEL_BASIC') return 'amazon.nova-lite-v1:0';
      return undefined;
    }),
  } as unknown as ConfigService;

  const bedrockSendMock = vi.fn();
  const bedrockClient = {
    send: bedrockSendMock,
  } as unknown as BedrockRuntimeClient;

  const service = new RoleplayService(prisma, config, bedrockClient);

  return {
    service,
    meetingFindManyMock,
    meetingFindFirstMock,
    playbookFindManyMock,
    playbookFindFirstMock,
    userFindFirstMock,
    sessionCreateMock,
    sessionFindFirstMock,
    sessionFindManyMock,
    sessionUpdateMock,
    sessionDeleteMock,
    bedrockSendMock,
  };
}

describe('RoleplayService', () => {
  it('getScenarios extrai cenários reais de reuniões COMPLETED priorizando severidade HIGH', async () => {
    const { service, meetingFindManyMock, playbookFindManyMock } =
      createService();

    meetingFindManyMock.mockResolvedValueOnce([
      {
        id: MEETING_ID,
        title: 'Call Enterprise Acme',
        createdAt: new Date('2026-12-08T10:00:00Z'),
        playbook: { id: 'pb-1', name: 'SPIN Selling' },
        objections: [
          {
            category: 'Timing / Prioridade',
            objection: 'Só conseguimos avaliar em março.',
            severity: 'LOW',
          },
          {
            category: 'Preço / Orçamento',
            objection: 'Valor anual 30% acima do budget.',
            severity: 'HIGH',
          },
        ],
        coachingRewrites: null,
        scorecardResults: null,
      },
    ]);
    playbookFindManyMock.mockResolvedValueOnce([
      { id: 'pb-1', name: 'SPIN Selling', methodology: 'SPIN' },
    ]);

    const result = await service.getScenarios(SELLER_A1);

    expect(meetingFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: ORG_A,
          userId: SELLER_A1.id,
        }),
      }),
    );
    expect(result.recommended).toHaveLength(2);
    expect(result.recommended[0].severity).toBe('HIGH');
    expect(result.recommended[0].category).toBe('Preço / Orçamento');
    expect(result.playbooks).toHaveLength(1);
  });

  it('createSession gera abertura do prospect via Bedrock e persiste sessão IN_PROGRESS', async () => {
    const { service, bedrockSendMock, sessionCreateMock } = createService();

    bedrockSendMock.mockResolvedValueOnce({
      output: {
        message: {
          content: [
            {
              text: JSON.stringify({
                prospectReply:
                  'Olha, o valor anual ficou bem acima do que aprovamos no Q4.',
                coachHint: 'Explore o impacto do problema antes de falar em desconto.',
              }),
            },
          ],
        },
      },
    });

    const now = new Date();
    sessionCreateMock.mockImplementationOnce((args: { data: Record<string, unknown> }) => ({
      id: SESSION_ID,
      ...args.data,
      finalScore: null,
      evaluation: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
      user: { id: SELLER_A1.id, name: 'Vendedor 1', email: SELLER_A1.email },
      meeting: null,
    }));

    const created = await service.createSession(SELLER_A1, {
      targetObjection: 'Valor anual acima do budget',
      objectionCategory: 'Preço / Orçamento',
      difficulty: RoleplayDifficulty.HARD,
    });

    expect(bedrockSendMock).toHaveBeenCalledTimes(1);
    expect(bedrockSendMock.mock.calls[0][0]).toBeInstanceOf(ConverseCommand);
    expect(created.status).toBe(RoleplayStatus.IN_PROGRESS);
    expect(created.difficulty).toBe(RoleplayDifficulty.HARD);
    expect(created.messages).toHaveLength(1);
    expect(created.messages[0].role).toBe('PROSPECT');
    expect(created.messages[0].coachHint).toContain('impacto');
  });

  it('sendMessage incrementa turnCount e bloqueia quando turnCount >= maxTurns', async () => {
    const { service, sessionFindFirstMock, sessionUpdateMock, bedrockSendMock } =
      createService();

    const baseSession = {
      id: SESSION_ID,
      organizationId: ORG_A,
      userId: SELLER_A1.id,
      meetingId: null,
      playbookId: null,
      title: 'Roleplay Preço',
      difficulty: RoleplayDifficulty.REALISTIC,
      scenarioContext: {
        prospectPersona: 'Diretor Comercial',
        companyContext: 'B2B',
        targetObjection: 'Está caro.',
      },
      messages: [
        {
          id: 'm1',
          role: 'PROSPECT',
          content: 'Está caro.',
          createdAt: '2026-12-09T10:00:00Z',
        },
      ],
      status: RoleplayStatus.IN_PROGRESS,
      turnCount: 0,
      maxTurns: 8,
      finalScore: null,
      evaluation: null,
      completedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      user: { id: SELLER_A1.id, name: 'Vendedor 1', email: SELLER_A1.email },
      meeting: null,
    };

    sessionFindFirstMock.mockResolvedValueOnce(baseSession);
    bedrockSendMock.mockResolvedValueOnce({
      output: {
        message: {
          content: [
            {
              text: JSON.stringify({
                prospectReply: 'Interessante esse cálculo de payback. Como funciona a implantação?',
                coachHint: 'Apresente o cronograma e proponha próximo passo.',
                shouldSuggestFinish: false,
              }),
            },
          ],
        },
      },
    });
    sessionUpdateMock.mockImplementationOnce((args: { data: Record<string, unknown> }) => ({
      ...baseSession,
      ...args.data,
    }));

    const updated = await service.sendMessage(SESSION_ID, SELLER_A1, {
      content: 'Nosso retorno se paga em 60 dias com aumento de conversão.',
    });
    expect(updated.turnCount).toBe(1);
    expect(updated.messages).toHaveLength(3);

    // Ao atingir maxTurns -> 400 BadRequest
    sessionFindFirstMock.mockResolvedValueOnce({
      ...baseSession,
      turnCount: 8,
      maxTurns: 8,
    });
    await expect(
      service.sendMessage(SESSION_ID, SELLER_A1, {
        content: 'Mais uma mensagem',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('finishSession avalia com Bedrock, salva COMPLETED + finalScore e aplica fallback defensivo em JSON malformado', async () => {
    const { service, sessionFindFirstMock, sessionUpdateMock, bedrockSendMock } =
      createService();

    const activeSession = {
      id: SESSION_ID,
      organizationId: ORG_A,
      userId: SELLER_A1.id,
      meetingId: null,
      playbookId: null,
      title: 'Roleplay Preço',
      difficulty: RoleplayDifficulty.REALISTIC,
      scenarioContext: {
        prospectPersona: 'CFO',
        companyContext: 'B2B',
        targetObjection: 'Caro',
      },
      messages: [
        { id: 'm1', role: 'PROSPECT', content: 'Caro', createdAt: '2026-12-09T10:00:00Z' },
        { id: 'm2', role: 'SELLER', content: 'ROI em 60d', createdAt: '2026-12-09T10:01:00Z' },
      ],
      status: RoleplayStatus.IN_PROGRESS,
      turnCount: 1,
      maxTurns: 8,
      finalScore: null,
      evaluation: null,
      completedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      user: { id: SELLER_A1.id, name: 'Vendedor 1', email: SELLER_A1.email },
      meeting: null,
    };

    // 1) JSON válido do Bedrock
    sessionFindFirstMock.mockResolvedValueOnce(activeSession);
    bedrockSendMock.mockResolvedValueOnce({
      output: {
        message: {
          content: [
            {
              text: JSON.stringify({
                overallScore: 88,
                objectionHandled: true,
                summary: 'Excelente ancoragem de valor.',
                strengths: ['Usou ROI concreto'],
                improvements: ['Confirmar data da próxima call'],
                playbookResults: [
                  { criterionTitle: 'ROI', passed: true, feedback: 'Muito bom' },
                ],
                idealResponseExample: 'Script ideal...',
              }),
            },
          ],
        },
      },
    });
    sessionUpdateMock.mockImplementationOnce((args: { data: Record<string, unknown> }) => ({
      ...activeSession,
      ...args.data,
    }));

    const evaluated = await service.finishSession(SESSION_ID, SELLER_A1);
    expect(evaluated.status).toBe(RoleplayStatus.COMPLETED);
    expect(evaluated.finalScore).toBe(88);
    expect(evaluated.evaluation?.objectionHandled).toBe(true);

    // 2) JSON malformado do Bedrock -> fallback defensivo sem lançar 500
    sessionFindFirstMock.mockResolvedValueOnce(activeSession);
    bedrockSendMock.mockResolvedValueOnce({
      output: {
        message: { content: [{ text: 'resposta quebrada sem json {{{' }] },
      },
    });
    sessionUpdateMock.mockImplementationOnce((args: { data: Record<string, unknown> }) => ({
      ...activeSession,
      ...args.data,
    }));

    const fallbackEval = await service.finishSession(SESSION_ID, SELLER_A1);
    expect(fallbackEval.status).toBe(RoleplayStatus.COMPLETED);
    expect(fallbackEval.finalScore).toBe(70);
    expect(fallbackEval.evaluation?.idealResponseExample).toBeTruthy();
  });

  it('garante isolamento Multi-Tenant (Org B -> 404) e RBAC (SELLER bloqueado em sessão de colega; MANAGER lista equipe)', async () => {
    const { service, sessionFindFirstMock, sessionFindManyMock } =
      createService();

    // Cross-tenant: Org B não encontra sessão da Org A
    sessionFindFirstMock.mockResolvedValueOnce(null);
    await expect(service.getSession(SESSION_ID, MANAGER_B)).rejects.toThrow(
      NotFoundException,
    );

    // SELLER_A2 tentando ver sessão do SELLER_A1 -> 403 Forbidden
    sessionFindFirstMock.mockResolvedValueOnce({
      id: SESSION_ID,
      organizationId: ORG_A,
      userId: SELLER_A1.id,
      meetingId: null,
      playbookId: null,
      title: 'Sessão do colega',
      difficulty: RoleplayDifficulty.REALISTIC,
      scenarioContext: { prospectPersona: 'P', companyContext: 'C', targetObjection: 'O' },
      messages: [],
      status: RoleplayStatus.IN_PROGRESS,
      turnCount: 0,
      maxTurns: 8,
      finalScore: null,
      evaluation: null,
      completedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      user: { id: SELLER_A1.id, name: 'V1', email: SELLER_A1.email },
      meeting: null,
    });
    await expect(service.getSession(SESSION_ID, SELLER_A2)).rejects.toThrow(
      ForbiddenException,
    );

    // SELLER tentando listar sessões de outro vendedor -> 403 Forbidden
    await expect(
      service.listSessions(SELLER_A2, { userId: SELLER_A1.id }),
    ).rejects.toThrow(ForbiddenException);

    // MANAGER consegue listar sessões de toda a equipe da sua organização
    sessionFindManyMock
      .mockResolvedValueOnce([
        {
          id: SESSION_ID,
          title: 'Treino Preço',
          difficulty: RoleplayDifficulty.REALISTIC,
          status: RoleplayStatus.COMPLETED,
          turnCount: 3,
          maxTurns: 8,
          finalScore: 90,
          scenarioContext: {
            prospectPersona: 'CFO',
            companyContext: 'B2B',
            targetObjection: 'Caro',
            objectionCategory: 'Preço / Orçamento',
          },
          meetingId: null,
          user: { id: SELLER_A1.id, name: 'Vendedor 1', email: SELLER_A1.email },
          completedAt: new Date(),
          createdAt: new Date(),
        },
      ])
      .mockResolvedValueOnce([
        { status: RoleplayStatus.COMPLETED, finalScore: 90 },
      ]);

    const teamList = await service.listSessions(MANAGER_A, {});
    expect(teamList.items).toHaveLength(1);
    expect(teamList.summary.completedCount).toBe(1);
    expect(teamList.summary.avgScore).toBe(90);
  });
});
