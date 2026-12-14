import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  CrmConnectionStatus,
  CrmProvider,
  ProposedActionStatus,
  ProposedActionType,
  UserRole,
} from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { PlanLimitException } from '../billing/plan-limit.exception.js';
import type { QuotaService } from '../billing/quota.service.js';
import { CrmTokenManager } from '../crm/crm-token.manager.js';
import type { CrmService } from '../crm/crm.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { ActionExecutionWorker } from './action-execution.worker.js';
import { ActionsService } from './actions.service.js';

const TEST_ENC_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const MANAGER_ORG_A: AuthenticatedUser = {
  id: '00000000-0000-4000-8000-000000000001',
  role: UserRole.MANAGER,
  plan: 'GROWTH',
  organizationId: 'org-a',
};

const SELLER_ORG_A: AuthenticatedUser = {
  id: '00000000-0000-4000-8000-000000000002',
  role: UserRole.SELLER,
  plan: 'GROWTH',
  organizationId: 'org-a',
};

describe('ActionsService, ActionExecutionWorker & CrmTokenManager (Fase 15)', () => {
  it('renova token OAuth do Pipedrive sob lock FOR UPDATE e criptografa com AES-256-GCM', async () => {
    const queryRawMock = vi.fn().mockResolvedValue([{ id: 'conn-1' }]);
    const updateMock = vi.fn().mockResolvedValue({});
    const tokenManager = new CrmTokenManager(
      {} as PrismaService,
      undefined,
      {
        encryptionKey: TEST_ENC_KEY,
        pipedriveClientId: 'client-id',
        pipedriveClientSecret: 'client-secret',
      },
    );
    const encRefresh = tokenManager.encryptToken('old-refresh-token');

    const expiringConn = {
      id: 'conn-1',
      organizationId: 'org-a',
      provider: CrmProvider.PIPEDRIVE,
      status: CrmConnectionStatus.CONNECTED,
      apiDomain: 'https://acme.pipedrive.com',
      accessTokenEncrypted: tokenManager.encryptToken('old-access'),
      refreshTokenEncrypted: encRefresh,
      tokenExpiresAt: new Date(Date.now() + 30_000), // expira em 30s (< 5min)
      dryRun: false,
    };

    const txMock = {
      $queryRaw: queryRawMock,
      crmConnection: {
        findUnique: vi.fn().mockResolvedValue(expiringConn),
        update: updateMock,
      },
    };

    const prismaMock = {
      crmConnection: {
        findUnique: vi.fn().mockResolvedValue(expiringConn),
      },
      $transaction: vi.fn((cb: (tx: typeof txMock) => unknown) => cb(txMock)),
    } as unknown as PrismaService;

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          access_token: 'brand-new-access',
          refresh_token: 'brand-new-refresh',
          expires_in: 3600,
          api_domain: 'https://acme.pipedrive.com',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const manager = new CrmTokenManager(prismaMock, undefined, {
      fetchFn: fetchMock,
      encryptionKey: TEST_ENC_KEY,
      pipedriveClientId: 'client-id',
      pipedriveClientSecret: 'client-secret',
    });

    const creds = await manager.resolveCredentials('conn-1');
    expect(queryRawMock).toHaveBeenCalledTimes(1);
    expect(creds.accessToken).toBe('brand-new-access');
    expect(updateMock).toHaveBeenCalledTimes(1);
    const savedData = updateMock.mock.calls[0][0].data as {
      accessTokenEncrypted: string;
    };
    expect(savedData.accessTokenEncrypted.startsWith('enc:v1:')).toBe(true);
    expect(manager.decryptToken(savedData.accessTokenEncrypted)).toBe(
      'brand-new-access',
    );
  });

  it('bloqueia aprovação de CRM real abaixo do plano GROWTH com HTTP 402 PlanLimitException', async () => {
    const actionRow = {
      id: 'act-1',
      organizationId: 'org-a',
      meetingId: 'meet-1',
      userId: MANAGER_ORG_A.id,
      type: ProposedActionType.CRM_CREATE_NOTE,
      status: ProposedActionStatus.PROPOSED,
      title: 'Nota no Pipedrive',
      targetDealId: 'deal-1',
      targetDealTitle: 'Acme',
    };

    const prismaMock = {
      proposedAction: {
        findMany: vi.fn().mockResolvedValue([actionRow]),
      },
    } as unknown as PrismaService;

    const crmServiceMock = {
      getActiveConnectionRecord: vi.fn().mockResolvedValue({
        id: 'conn-pd',
        provider: CrmProvider.PIPEDRIVE,
        status: CrmConnectionStatus.CONNECTED,
      }),
    } as unknown as CrmService;

    const quotaMock = {
      assertCanUseCrmSync: vi.fn().mockRejectedValue(
        new PlanLimitException({
          code: 'FEATURE_NOT_IN_PLAN',
          message: 'CRM nativo requer plano Growth.',
          currentPlan: 'STARTER',
          requiredPlan: 'GROWTH',
        }),
      ),
    } as unknown as QuotaService;

    const workerMock = { triggerSoon: vi.fn() } as unknown as ActionExecutionWorker;
    const service = new ActionsService(
      prismaMock,
      crmServiceMock,
      workerMock,
      quotaMock,
    );

    await expect(
      service.approveActions(MANAGER_ORG_A, { actionIds: ['act-1'] }),
    ).rejects.toBeInstanceOf(PlanLimitException);
  });

  it('executa ação em modo Dry-Run marcando EXECUTED + executedInDryRun=true sem chamar adapter externo', async () => {
    const updateActionMock = vi.fn().mockResolvedValue({});
    const updateConnMock = vi.fn().mockResolvedValue({});
    const auditCreateMock = vi.fn().mockResolvedValue({});

    const prismaMock = {
      crmConnection: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'conn-mock',
          organizationId: 'org-a',
          provider: CrmProvider.MOCK,
          status: CrmConnectionStatus.CONNECTED,
          dryRun: true,
        }),
      },
      actionAuditLog: {
        create: auditCreateMock,
      },
      $transaction: vi.fn(
        (
          cb: (tx: {
            proposedAction: { update: typeof updateActionMock };
            crmConnection: { update: typeof updateConnMock };
            actionAuditLog: { create: typeof auditCreateMock };
          }) => unknown,
        ) =>
          cb({
            proposedAction: { update: updateActionMock },
            crmConnection: { update: updateConnMock },
            actionAuditLog: { create: auditCreateMock },
          }),
      ),
    } as unknown as PrismaService;

    const adapterCreateNote = vi.fn();
    const crmServiceMock = {
      buildExecutionContext: vi.fn().mockResolvedValue({
        connectionId: 'conn-mock',
        organizationId: 'org-a',
        provider: CrmProvider.MOCK,
        accessToken: 'mock',
        apiDomain: 'https://mock.crm.local',
        dryRun: true,
      }),
      getAdapter: vi.fn().mockReturnValue({
        createNote: adapterCreateNote,
      }),
    } as unknown as CrmService;

    const worker = new ActionExecutionWorker(prismaMock, crmServiceMock);
    await worker.executeClaimedRow({
      id: 'act-dry',
      organizationId: 'org-a',
      meetingId: 'meet-1',
      userId: MANAGER_ORG_A.id,
      crmConnectionId: 'conn-mock',
      type: ProposedActionType.CRM_CREATE_NOTE,
      title: 'Nota teste',
      targetDealId: 'deal-101',
      targetDealTitle: 'Acme',
      payload: { content: 'Conteúdo' },
      attempts: 1,
      maxAttempts: 5,
    });

    expect(adapterCreateNote).not.toHaveBeenCalled();
    expect(updateActionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'act-dry' },
        data: expect.objectContaining({
          status: ProposedActionStatus.EXECUTED,
          executedInDryRun: true,
        }),
      }),
    );
  });

  it('rejeita Undo em ação irreversível (FOLLOWUP_EMAIL_DRAFT) e permite Undo em ação reversível EXECUTED', async () => {
    const irreversibleAction = {
      id: 'act-irrev',
      organizationId: 'org-a',
      userId: MANAGER_ORG_A.id,
      type: ProposedActionType.FOLLOWUP_EMAIL_DRAFT,
      status: ProposedActionStatus.EXECUTED,
      isReversible: false,
      externalResourceId: 'draft_123',
      executedInDryRun: false,
    };

    const reversibleAction = {
      id: 'act-rev',
      organizationId: 'org-a',
      userId: MANAGER_ORG_A.id,
      crmConnectionId: 'conn-mock',
      type: ProposedActionType.CRM_CREATE_NOTE,
      status: ProposedActionStatus.EXECUTED,
      isReversible: true,
      externalResourceId: 'dryrun_123456',
      executedInDryRun: true,
    };

    const updateMock = vi.fn().mockResolvedValue({
      ...reversibleAction,
      status: ProposedActionStatus.UNDONE,
    });
    const auditMock = vi.fn().mockResolvedValue({});

    const prismaMock = {
      proposedAction: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce(irreversibleAction)
          .mockResolvedValueOnce(reversibleAction),
      },
      $transaction: vi.fn(
        (
          cb: (tx: {
            proposedAction: { update: typeof updateMock };
            actionAuditLog: { create: typeof auditMock };
          }) => unknown,
        ) =>
          cb({
            proposedAction: { update: updateMock },
            actionAuditLog: { create: auditMock },
          }),
      ),
    } as unknown as PrismaService;

    const service = new ActionsService(
      prismaMock,
      {} as CrmService,
      { triggerSoon: vi.fn() } as unknown as ActionExecutionWorker,
    );

    await expect(
      service.undoAction(MANAGER_ORG_A, 'act-irrev'),
    ).rejects.toBeInstanceOf(BadRequestException);

    const undone = await service.undoAction(MANAGER_ORG_A, 'act-rev');
    expect(undone.status).toBe(ProposedActionStatus.UNDONE);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          fromStatus: ProposedActionStatus.EXECUTED,
          toStatus: ProposedActionStatus.UNDONE,
        }),
      }),
    );
  });

  it('gera link 1-toque com hash SHA-256 e bloqueia token expirado', async () => {
    const createTokenMock = vi.fn().mockResolvedValue({});
    const findTokenMock = vi.fn().mockResolvedValue({
      id: 'tok-1',
      organizationId: 'org-a',
      meetingId: 'meet-1',
      createdByUserId: MANAGER_ORG_A.id,
      expiresAt: new Date(Date.now() - 1000), // expirado
      revokedAt: null,
      meeting: { id: 'meet-1', title: 'Call', scheduledAt: new Date() },
    });

    const prismaMock = {
      meeting: {
        findFirst: vi.fn().mockResolvedValue({ id: 'meet-1', title: 'Call' }),
      },
      actionApprovalToken: {
        create: createTokenMock,
        findUnique: findTokenMock,
      },
    } as unknown as PrismaService;

    const service = new ActionsService(
      prismaMock,
      {} as CrmService,
      { triggerSoon: vi.fn() } as unknown as ActionExecutionWorker,
    );

    const created = await service.createApprovalLink(MANAGER_ORG_A, 'meet-1');
    expect(created.token.length).toBeGreaterThanOrEqual(32);
    expect(created.approvalUrl).toContain(`/approve/${created.token}`);

    // Garante que o token cru NÃO foi salvo no banco (apenas SHA-256 de 64 chars hex)
    const savedHash = createTokenMock.mock.calls[0][0].data.tokenHash as string;
    expect(savedHash).toMatch(/^[0-9a-f]{64}$/);
    expect(savedHash).not.toBe(created.token);

    // Token expirado retorna 404 NotFoundException
    await expect(
      service.getApprovalLinkContext(created.token),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('isola RBAC: SELLER não pode editar ação de outro vendedor', async () => {
    const prismaMock = {
      proposedAction: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'act-other',
          organizationId: 'org-a',
          userId: MANAGER_ORG_A.id, // pertence a outro usuário
          status: ProposedActionStatus.PROPOSED,
        }),
      },
    } as unknown as PrismaService;

    const service = new ActionsService(
      prismaMock,
      {} as CrmService,
      { triggerSoon: vi.fn() } as unknown as ActionExecutionWorker,
    );

    await expect(
      service.updateAction(SELLER_ORG_A, 'act-other', { title: 'Alterado' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
