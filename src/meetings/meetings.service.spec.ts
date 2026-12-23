import {
  type BedrockRuntimeClient,
  ConverseCommand,
} from '@aws-sdk/client-bedrock-runtime';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { ActionItemType, MeetingStatus, Plan, UserRole } from '@prisma/client';
import { vi } from 'vitest';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { WebhookOutboxWorker } from '../integrations/webhook-outbox.worker.js';
import { WebhooksService } from '../integrations/webhooks.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CreateUploadUrlDto } from './dto/create-upload-url.dto.js';
import {
  MeetingsGateway,
  orgManagersRoom,
  userRoom,
} from './meetings.gateway.js';
import { MeetingsService } from './meetings.service.js';

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi
    .fn()
    .mockResolvedValue('https://signed-s3-url.example/original.mp4'),
}));

const ORG_A = '00000000-0000-4000-8000-000000000001';
const ORG_B = '00000000-0000-4000-8000-000000000002';
const OWNER_ID = 'a1a1a1a1-0000-4000-8000-000000000001';
const COLLEAGUE_SELLER_ID = 'b2b2b2b2-0000-4000-8000-000000000002';
const OTHER_ORG_MANAGER_ID = 'c3c3c3c3-0000-4000-8000-000000000003';
const MEETING_ID = '22222222-2222-4222-8222-222222222222';
const OWNER_AUDIO = `s3://test-bucket/meetings/${OWNER_ID}/${MEETING_ID}/audio.mp3`;

const MANAGER_A: AuthenticatedUser = {
  id: OWNER_ID,
  organizationId: ORG_A,
  role: UserRole.MANAGER,
};
const SELLER_A: AuthenticatedUser = {
  id: COLLEAGUE_SELLER_ID,
  organizationId: ORG_A,
  role: UserRole.SELLER,
};
const MANAGER_B: AuthenticatedUser = {
  id: OTHER_ORG_MANAGER_ID,
  organizationId: ORG_B,
  role: UserRole.MANAGER,
};

describe('MeetingsService & MeetingsGateway (Multi-Tenant Organization + RBAC)', () => {
  const createService = () => {
    const tx = {
      meeting: {
        findUnique: vi.fn().mockResolvedValue({
          id: MEETING_ID,
          organizationId: ORG_A,
          title: 'Reunião iFood',
          userId: OWNER_ID,
          status: MeetingStatus.PENDING,
          audioUrl: null,
          complianceScore: null,
          actionItems: [],
        }),
        update: vi.fn().mockResolvedValue({}),
        create: vi.fn(),
      },
      user: { upsert: vi.fn() },
      complianceScore: { upsert: vi.fn().mockResolvedValue({}) },
      actionItem: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        createMany: vi.fn().mockResolvedValue({ count: 2 }),
      },
    };

    const findManyMock = vi.fn().mockResolvedValue([
      {
        id: MEETING_ID,
        title: 'Reunião iFood',
        status: MeetingStatus.COMPLETED,
        createdAt: new Date('2026-11-17T10:00:00Z'),
        user: {
          id: OWNER_ID,
          name: 'Ana Gestora',
          email: 'ana@orga.com',
        },
        complianceScore: {
          score: '90.00',
          notes: 'Categoria: NEGOTIATION\n\nResumo: Teste',
        },
        _count: {
          actionItems: 3,
        },
      },
    ]);

    const findFirstMock = vi.fn().mockResolvedValue({
      id: MEETING_ID,
      organizationId: ORG_A,
      title: 'Reunião iFood',
      scheduledAt: new Date('2026-11-17T10:00:00Z'),
      videoUrl: `s3://test-bucket/meetings/${OWNER_ID}/${MEETING_ID}/original.mp4`,
      audioUrl: OWNER_AUDIO,
      status: MeetingStatus.COMPLETED,
      userId: OWNER_ID,
      user: {
        id: OWNER_ID,
        name: 'Ana Gestora',
        email: 'ana@orga.com',
      },
      createdAt: new Date('2026-11-17T10:00:00Z'),
      updatedAt: new Date('2026-11-17T10:05:00Z'),
      complianceScore: {
        id: '33333333-3333-4333-8333-333333333333',
        score: '90.00',
        notes: 'Resumo: Teste\n\nPalavras-chave: iFood, orçamento',
        createdAt: new Date('2026-11-17T10:05:00Z'),
        updatedAt: new Date('2026-11-17T10:05:00Z'),
      },
      actionItems: [
        {
          id: '44444444-4444-4444-8444-444444444444',
          type: ActionItemType.TASK,
          description: 'Orçamento entre R$ 25.000 e R$ 30.000',
          createdAt: new Date('2026-11-17T10:05:00Z'),
          updatedAt: new Date('2026-11-17T10:05:00Z'),
        },
      ],
    });

    const userFindUniqueMock = vi.fn().mockResolvedValue({
      id: OWNER_ID,
      organizationId: ORG_A,
      plan: Plan.BASIC,
      organization: { plan: Plan.BASIC },
    });
    const userFindFirstMock = vi
      .fn()
      .mockResolvedValue({ id: COLLEAGUE_SELLER_ID });
    const meetingCreateMock = vi.fn().mockResolvedValue({});
    const meetingUpdateManyMock = vi.fn().mockResolvedValue({ count: 0 });
    const meetingDeleteMock = vi.fn().mockResolvedValue({});
    const meetingUpdateMock = vi.fn().mockResolvedValue({});
    const playbookFindFirstMock = vi.fn().mockResolvedValue(null);
    const bedrockSendMock = vi.fn().mockResolvedValue({
      output: {
        message: {
          content: [
            {
              text: JSON.stringify({
                subject: 'Próximos passos — Reunião iFood',
                body: 'Olá! Obrigado pela conversa de hoje.\n\nSeguimos com o orçamento alinhado.',
              }),
            },
          ],
        },
      },
    });
    const bedrockClient = {
      send: bedrockSendMock,
    } as unknown as BedrockRuntimeClient;

    const prisma = {
      user: {
        findUnique: userFindUniqueMock,
        findFirst: userFindFirstMock,
      },
      playbook: {
        findFirst: playbookFindFirstMock,
      },
      meeting: {
        findMany: findManyMock,
        findFirst: findFirstMock,
        create: meetingCreateMock,
        updateMany: meetingUpdateManyMock,
        delete: meetingDeleteMock,
        update: meetingUpdateMock,
      },
      $transaction: vi.fn(
        async (cb: (client: typeof tx) => Promise<unknown>) => cb(tx),
      ),
    } as unknown as PrismaService;

    const roomEmit = vi.fn();
    const serverTo = vi.fn(() => ({ emit: roomEmit }));
    const serverEmit = vi.fn();
    const gateway = new MeetingsGateway({} as JwtService);
    (gateway as unknown as { server: unknown }).server = {
      to: serverTo,
      emit: serverEmit,
    };

    const config = {
      get: vi.fn(() => undefined),
      getOrThrow: vi.fn((key: string) => {
        if (key === 'S3_BUCKET_NAME') return 'test-bucket';
        if (key === 'AWS_REGION') return 'us-east-2';
        return 'test';
      }),
    } as unknown as ConfigService;

    const enqueueForMeetingInTransactionMock = vi.fn().mockResolvedValue(1);
    const webhooksService = {
      enqueueForMeetingInTransaction: enqueueForMeetingInTransactionMock,
    } as unknown as WebhooksService;
    const triggerSoonMock = vi.fn();
    const webhookOutboxWorker = {
      triggerSoon: triggerSoonMock,
    } as unknown as WebhookOutboxWorker;

    const service = new MeetingsService(
      prisma,
      gateway,
      config,
      webhooksService,
      bedrockClient,
      webhookOutboxWorker,
    );
    return {
      service,
      tx,
      prisma,
      userFindUniqueMock,
      userFindFirstMock,
      meetingCreateMock,
      meetingUpdateManyMock,
      meetingDeleteMock,
      meetingUpdateMock,
      playbookFindFirstMock,
      bedrockSendMock,
      findManyMock,
      findFirstMock,
      serverTo,
      roomEmit,
      serverEmit,
      enqueueForMeetingInTransactionMock,
      triggerSoonMock,
    };
  };

  it('MANAGER lista todas as reuniões da organização e pode filtrar por vendedor da mesma org', async () => {
    const { service, findManyMock, userFindFirstMock } = createService();
    const page = await service.findAllForActor(MANAGER_A, {
      limit: 10,
      filterUserId: COLLEAGUE_SELLER_ID,
    });

    expect(userFindFirstMock).toHaveBeenCalledWith({
      where: { id: COLLEAGUE_SELLER_ID, organizationId: ORG_A },
      select: { id: true },
    });
    expect(page.items).toHaveLength(1);
    expect(page.items[0].owner.name).toBe('Ana Gestora');
    expect(page.items[0].complianceScore).toBe(90);
    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: ORG_A,
          userId: COLLEAGUE_SELLER_ID,
        }),
        take: 11,
      }),
    );
  });

  it('RBAC: SELLER vê apenas as próprias reuniões e recebe 403 Forbidden ao tentar filtrar ou acessar reunião de colega', async () => {
    const { service, findManyMock, findFirstMock, meetingDeleteMock } =
      createService();

    // Listagem do próprio SELLER filtra por organizationId + userId próprio
    await service.findAllForActor(SELLER_A, { limit: 20 });
    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: ORG_A,
          userId: COLLEAGUE_SELLER_ID,
        }),
      }),
    );

    // SELLER tentando filtrar por outro vendedor -> 403 Forbidden
    await expect(
      service.findAllForActor(SELLER_A, { filterUserId: OWNER_ID }),
    ).rejects.toThrow(ForbiddenException);

    // SELLER tentando ver detalhes da reunião do colega OWNER_ID na mesma Org A -> 403 Forbidden
    await expect(service.findOneById(MEETING_ID, SELLER_A)).rejects.toThrow(
      ForbiddenException,
    );

    // SELLER tentando excluir reunião do colega na mesma Org A -> 403 Forbidden
    findFirstMock.mockResolvedValueOnce({ id: MEETING_ID, userId: OWNER_ID });
    await expect(service.removeById(MEETING_ID, SELLER_A)).rejects.toThrow(
      ForbiddenException,
    );
    expect(meetingDeleteMock).not.toHaveBeenCalled();
  });

  it('isolamento entre organizações: MANAGER da Org B recebe 404 ao tentar ver, reprocessar ou deletar reunião da Org A', async () => {
    const { service, findFirstMock, meetingDeleteMock } = createService();
    findFirstMock.mockResolvedValue(null);

    await expect(service.findOneById(MEETING_ID, MANAGER_B)).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.removeById(MEETING_ID, MANAGER_B)).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.reprocessById(MEETING_ID, MANAGER_B)).rejects.toThrow(
      NotFoundException,
    );

    expect(findFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: MEETING_ID, organizationId: ORG_B },
      }),
    );
    expect(meetingDeleteMock).not.toHaveBeenCalled();
  });

  it('webhook salva, emite para sala do dono + gestores da organização e enfileira webhooks no Outbox da organização', async () => {
    const {
      service,
      tx,
      serverTo,
      roomEmit,
      serverEmit,
      enqueueForMeetingInTransactionMock,
      triggerSoonMock,
    } = createService();

    const result = await service.processAwsWebhook({
      meetingId: MEETING_ID,
      status: MeetingStatus.COMPLETED,
      audioUrl: OWNER_AUDIO,
      complianceScore: 90,
      type: 'FOLLOW_UP',
      actionItems: ['R$ 25.000 a R$ 30.000', 'aprovar até sexta-feira'],
    });

    expect(result).toEqual({ meetingId: MEETING_ID });
    expect(serverEmit).not.toHaveBeenCalled();
    expect(serverTo).toHaveBeenCalledWith([
      userRoom(OWNER_ID),
      orgManagersRoom(ORG_A),
    ]);
    expect(roomEmit).toHaveBeenCalledWith(
      'meeting.analyzed',
      expect.objectContaining({
        meetingId: MEETING_ID,
        complianceScore: 90,
      }),
    );
    expect(enqueueForMeetingInTransactionMock).toHaveBeenCalledWith(
      tx,
      ORG_A,
      expect.objectContaining({ id: MEETING_ID, complianceScore: 90 }),
    );
    expect(triggerSoonMock).toHaveBeenCalledTimes(1);
  });

  it('webhook rejeita audioUrl que aponta para arquivo de outro tenant', async () => {
    const { service, tx } = createService();

    await expect(
      service.processAwsWebhook({
        meetingId: MEETING_ID,
        complianceScore: 80,
        audioUrl: `s3://test-bucket/meetings/${COLLEAGUE_SELLER_ID}/${MEETING_ID}/audio.mp3`,
        actionItems: [],
      }),
    ).rejects.toThrow(BadRequestException);
    expect(tx.meeting.update).not.toHaveBeenCalled();
  });

  it('createUploadUrl usa Organization.plan como fonte de verdade, preserva prefixo meetings/{userId}/{meetingId}/ e ignora plan no payload', async () => {
    const { service, userFindUniqueMock, meetingCreateMock } = createService();
    const signedUrlMock = vi.mocked(getSignedUrl);
    signedUrlMock.mockClear();

    userFindUniqueMock.mockResolvedValueOnce({
      id: OWNER_ID,
      organizationId: ORG_A,
      plan: Plan.BASIC,
      organization: { plan: Plan.ENTERPRISE },
    });

    const result = await service.createUploadUrl(MANAGER_A, {
      title: 'Negociação Enterprise',
      fileSize: 2048,
    });

    expect(result.requiredHeaders).toEqual({
      'Content-Type': 'video/mp4',
    });
    const command = signedUrlMock.mock.calls[0]?.[1] as PutObjectCommand;
    expect(command.input.Metadata).toEqual({ plan: 'ENTERPRISE' });
    expect(command.input.Key).toMatch(
      new RegExp(`^meetings/${OWNER_ID}/[0-9a-f-]+/original\\.mp4$`),
    );
    expect(meetingCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: ORG_A,
          userId: OWNER_ID,
        }),
      }),
    );

    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });
    await expect(
      pipe.transform(
        { title: 'Reunião', fileSize: 1024, plan: 'ENTERPRISE' },
        { type: 'body', metatype: CreateUploadUrlDto },
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('createUploadUrl lança UnauthorizedException se o usuário não existir no banco', async () => {
    const { service, userFindUniqueMock } = createService();
    userFindUniqueMock.mockResolvedValueOnce(null);

    await expect(
      service.createUploadUrl(MANAGER_A, { title: 'Teste', fileSize: 1024 }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('idempotência (at-least-once SQS): entrega duplicada não duplica actionItems nem re-enfileira webhooks', async () => {
    const {
      service,
      tx,
      roomEmit,
      enqueueForMeetingInTransactionMock,
      triggerSoonMock,
    } = createService();

    const payload = {
      meetingId: MEETING_ID,
      status: MeetingStatus.COMPLETED,
      audioUrl: OWNER_AUDIO,
      complianceScore: 90,
      type: 'FOLLOW_UP' as const,
      notes: 'Resumo: Proposta aceita',
      actionItems: ['Enviar contrato'],
    };

    tx.meeting.findUnique.mockResolvedValueOnce({
      id: MEETING_ID,
      organizationId: ORG_A,
      title: 'Reunião iFood',
      userId: OWNER_ID,
      status: MeetingStatus.PENDING,
      audioUrl: null,
      complianceScore: null,
      actionItems: [],
    });
    await service.processAwsWebhook(payload);

    tx.meeting.findUnique.mockResolvedValueOnce({
      id: MEETING_ID,
      organizationId: ORG_A,
      title: 'Reunião iFood',
      userId: OWNER_ID,
      status: MeetingStatus.COMPLETED,
      audioUrl: OWNER_AUDIO,
      complianceScore: { score: '90.00', notes: 'Resumo: Proposta aceita' },
      actionItems: [{ type: ActionItemType.TASK, description: 'Enviar contrato' }],
    });
    await service.processAwsWebhook(payload);

    expect(tx.actionItem.createMany).toHaveBeenCalledTimes(1);
    expect(roomEmit).toHaveBeenCalledTimes(1);
    expect(enqueueForMeetingInTransactionMock).toHaveBeenCalledTimes(1);
    expect(triggerSoonMock).toHaveBeenCalledTimes(1);
  });

  it('markStalePendingMeetings marca reuniões PENDING > 30 min como FAILED', async () => {
    const { service, meetingUpdateManyMock } = createService();
    meetingUpdateManyMock.mockResolvedValueOnce({ count: 2 });

    const count = await service.markStalePendingMeetings(ORG_A);
    expect(count).toBe(2);
    expect(meetingUpdateManyMock).toHaveBeenCalledWith({
      where: {
        organizationId: ORG_A,
        status: MeetingStatus.PENDING,
        createdAt: { lt: expect.any(Date) },
      },
      data: { status: MeetingStatus.FAILED },
    });
  });

  it('paginação cursor-based retorna nextCursor quando há mais itens e respeita teto máximo de 50', async () => {
    const { service, findManyMock } = createService();
    findManyMock.mockResolvedValueOnce([
      {
        id: 'm-1',
        title: 'Call 1',
        status: MeetingStatus.COMPLETED,
        createdAt: new Date('2026-12-02T10:00:00Z'),
        user: { id: OWNER_ID, name: 'Ana Gestora', email: 'ana@orga.com' },
        complianceScore: null,
        _count: { actionItems: 0 },
      },
      {
        id: 'm-2',
        title: 'Call 2',
        status: MeetingStatus.COMPLETED,
        createdAt: new Date('2026-12-01T10:00:00Z'),
        user: { id: OWNER_ID, name: 'Ana Gestora', email: 'ana@orga.com' },
        complianceScore: null,
        _count: { actionItems: 0 },
      },
    ]);

    const page = await service.findAllForActor(MANAGER_A, {
      limit: 1,
      cursor: MEETING_ID,
    });
    expect(page.items).toHaveLength(1);
    expect(page.items[0].id).toBe('m-1');
    expect(page.nextCursor).toBe('m-1');
    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 2,
        cursor: { id: MEETING_ID },
        skip: 1,
      }),
    );

    // Teto máximo de 50 (limit 999 -> take 51)
    findManyMock.mockResolvedValueOnce([]);
    await service.findAllForActor(MANAGER_A, { limit: 999 });
    expect(findManyMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ take: 51 }),
    );
  });

  it('reprocessById rejeita reuniões COMPLETED e gera uploadUrl em fallback para FAILED', async () => {
    const { service, findFirstMock, meetingUpdateMock } = createService();

    findFirstMock.mockResolvedValueOnce({
      id: MEETING_ID,
      userId: OWNER_ID,
      status: MeetingStatus.COMPLETED,
      videoUrl: 's3://test-bucket/x',
      createdAt: new Date(),
      organization: { plan: Plan.BASIC },
    });
    await expect(service.reprocessById(MEETING_ID, MANAGER_A)).rejects.toThrow(
      BadRequestException,
    );

    findFirstMock.mockResolvedValueOnce({
      id: MEETING_ID,
      userId: OWNER_ID,
      status: MeetingStatus.FAILED,
      videoUrl: 's3://test-bucket/x',
      createdAt: new Date(Date.now() - 60 * 60 * 1000),
      organization: { plan: Plan.BASIC },
    });
    const res = await service.reprocessById(MEETING_ID, MANAGER_A);
    expect(res.mode).toBe('reupload');
    expect(res.status).toBe(MeetingStatus.PENDING);
    expect(res.uploadUrl).toBe('https://signed-s3-url.example/original.mp4');
    expect(meetingUpdateMock).toHaveBeenCalled();
  });

  it('findOneById retorna detalhes com Presigned URL e dados do dono filtrando por id + organizationId', async () => {
    const { service, findFirstMock } = createService();
    const detail = await service.findOneById(MEETING_ID, MANAGER_A);

    expect(findFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: MEETING_ID, organizationId: ORG_A },
      }),
    );
    expect(detail.videoUrl).toBe(
      'https://signed-s3-url.example/original.mp4',
    );
    expect(detail.complianceScore?.score).toBe(90);
    expect(detail.owner.name).toBe('Ana Gestora');
  });

  it('webhook para reunião inexistente retorna 404 e NÃO cria usuário/reunião', async () => {
    const { service, tx, roomEmit } = createService();
    tx.meeting.findUnique.mockResolvedValueOnce(null);

    await expect(
      service.processAwsWebhook({
        meetingId: MEETING_ID,
        complianceScore: 80,
        actionItems: [],
      }),
    ).rejects.toThrow(NotFoundException);
    expect(tx.meeting.create).not.toHaveBeenCalled();
    expect(tx.user.upsert).not.toHaveBeenCalled();
    expect(roomEmit).not.toHaveBeenCalled();
  });

  it('não emite evento WebSocket se a transação no Prisma falhar', async () => {
    const { service, prisma, roomEmit } = createService();
    (prisma.$transaction as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('DB connection error'),
    );

    await expect(
      service.processAwsWebhook({
        meetingId: MEETING_ID,
        complianceScore: 80,
        actionItems: ['Teste'],
      }),
    ).rejects.toThrow();
    expect(roomEmit).not.toHaveBeenCalled();
  });

  it('transactional outbox: enfileira webhooks na mesma transação do COMPLETED, dispara triggerSoon e não enfileira se transação falhar', async () => {
    const {
      service,
      tx,
      prisma,
      enqueueForMeetingInTransactionMock,
      triggerSoonMock,
    } = createService();

    const res = await service.processAwsWebhook({
      meetingId: MEETING_ID,
      status: MeetingStatus.COMPLETED,
      audioUrl: OWNER_AUDIO,
      complianceScore: 62,
      type: 'FOLLOW_UP',
      notes: 'Resumo: Score abaixo da meta',
      actionItems: ['Revisar script'],
    });

    expect(res).toEqual({ meetingId: MEETING_ID });
    expect(enqueueForMeetingInTransactionMock).toHaveBeenCalledTimes(1);
    expect(enqueueForMeetingInTransactionMock).toHaveBeenCalledWith(
      tx,
      ORG_A,
      expect.objectContaining({
        id: MEETING_ID,
        complianceScore: 62,
      }),
    );
    expect(triggerSoonMock).toHaveBeenCalledTimes(1);

    // Se a transação falhar, triggerSoon NÃO é chamado
    triggerSoonMock.mockClear();
    (prisma.$transaction as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('Tx rollback'),
    );
    await expect(
      service.processAwsWebhook({
        meetingId: MEETING_ID,
        status: MeetingStatus.COMPLETED,
        complianceScore: 80,
        actionItems: [],
      }),
    ).rejects.toThrow();
    expect(triggerSoonMock).not.toHaveBeenCalled();
  });

  it('createUploadUrl inclui x-amz-meta-playbook-id em requiredHeaders e persiste playbookId quando informado', async () => {
    const PLAYBOOK_ID = '55555555-5555-4555-8555-555555555555';
    const { service, playbookFindFirstMock, meetingCreateMock } =
      createService();
    playbookFindFirstMock.mockResolvedValueOnce({ id: PLAYBOOK_ID });
    vi.mocked(getSignedUrl).mockClear();

    const result = await service.createUploadUrl(MANAGER_A, {
      title: 'Discovery SPIN',
      fileSize: 2048,
      playbookId: PLAYBOOK_ID,
    });

    expect(result.requiredHeaders).toEqual({
      'Content-Type': 'video/mp4',
      'x-amz-meta-playbook-id': PLAYBOOK_ID,
    });

    const signedCall = vi.mocked(getSignedUrl).mock.calls[0];
    const putCommand = signedCall[1] as PutObjectCommand;
    expect(putCommand.input.Metadata).toEqual({
      plan: Plan.BASIC,
      'playbook-id': PLAYBOOK_ID,
    });
    expect(signedCall[2]).toEqual(
      expect.objectContaining({
        unhoistableHeaders: new Set(['x-amz-meta-playbook-id']),
      }),
    );
    expect(meetingCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ playbookId: PLAYBOOK_ID }),
      }),
    );
  });

  it('createUploadUrl rejeita playbookId inexistente ou de outra organização com 404', async () => {
    const { service, playbookFindFirstMock } = createService();
    playbookFindFirstMock.mockResolvedValueOnce(null);

    await expect(
      service.createUploadUrl(MANAGER_A, {
        title: 'Discovery SPIN',
        fileSize: 1024,
        playbookId: '66666666-6666-4666-8666-666666666666',
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('processAwsWebhook persiste scorecardResults e emite no WebSocket mantendo retrocompatibilidade', async () => {
    const { service, tx, roomEmit } = createService();
    const scorecard = [
      {
        criterionId: 'spin-1',
        title: 'Situação',
        weight: 4,
        met: true,
        score: 92,
        evidence: 'Vendedor mapeou o CRM atual.',
        coachingTip: 'Aprofundar métricas de conversão.',
      },
    ];

    await service.processAwsWebhook({
      meetingId: MEETING_ID,
      status: MeetingStatus.COMPLETED,
      audioUrl: OWNER_AUDIO,
      complianceScore: 92,
      type: 'DEMO',
      notes: 'Resumo: Excelente discovery',
      actionItems: ['Enviar proposta até sexta'],
      scorecardResults: scorecard,
    });

    expect(tx.meeting.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          scorecardResults: scorecard,
        }),
      }),
    );
    expect(roomEmit).toHaveBeenCalledWith(
      'meeting.analyzed',
      expect.objectContaining({
        scorecardResults: scorecard,
      }),
    );
  });

  it('generateFollowUpEmail invoca Bedrock, salva cache e reutiliza cache no mesmo tom (e força regenerate)', async () => {
    const { service, findFirstMock, meetingUpdateMock, bedrockSendMock } =
      createService();

    const completedMeeting = {
      id: MEETING_ID,
      organizationId: ORG_A,
      title: 'Reunião iFood',
      status: MeetingStatus.COMPLETED,
      userId: OWNER_ID,
      user: { id: OWNER_ID, name: 'Ana Gestora', email: 'ana@orga.com' },
      organization: { name: 'Org A', plan: Plan.BASIC },
      playbook: { id: 'pb-1', name: 'SPIN', methodology: 'SPIN' },
      complianceScore: { score: '90.00', notes: 'Resumo: Cliente interessado' },
      actionItems: [
        { type: ActionItemType.TASK, description: 'Enviar proposta comercial' },
      ],
      scorecardResults: null,
      followUpEmail: null,
    };
    findFirstMock.mockResolvedValueOnce(completedMeeting);

    const first = await service.generateFollowUpEmail(MEETING_ID, MANAGER_A, {
      tone: 'CONSULTATIVE',
    });

    expect(first.cached).toBe(false);
    expect(first.tone).toBe('CONSULTATIVE');
    expect(first.subject).toContain('Reunião iFood');
    expect(bedrockSendMock).toHaveBeenCalledTimes(1);
    expect(bedrockSendMock.mock.calls[0][0]).toBeInstanceOf(ConverseCommand);
    expect(meetingUpdateMock).toHaveBeenCalledTimes(1);

    // 2ª chamada com o mesmo tom usa o cache sem chamar Bedrock novamente
    findFirstMock.mockResolvedValueOnce({
      ...completedMeeting,
      followUpEmail: {
        tone: first.tone,
        subject: first.subject,
        body: first.body,
        generatedAt: first.generatedAt,
      },
    });
    const second = await service.generateFollowUpEmail(MEETING_ID, MANAGER_A, {
      tone: 'CONSULTATIVE',
    });
    expect(second.cached).toBe(true);
    expect(bedrockSendMock).toHaveBeenCalledTimes(1);

    // 3ª chamada com regenerate=true força nova chamada ao Bedrock
    findFirstMock.mockResolvedValueOnce({
      ...completedMeeting,
      followUpEmail: {
        tone: first.tone,
        subject: first.subject,
        body: first.body,
        generatedAt: first.generatedAt,
      },
    });
    const third = await service.generateFollowUpEmail(MEETING_ID, MANAGER_A, {
      tone: 'CONSULTATIVE',
      regenerate: true,
    });
    expect(third.cached).toBe(false);
    expect(bedrockSendMock).toHaveBeenCalledTimes(2);
  });

  it('generateFollowUpEmail bloqueia reunião PENDING (400), cross-org (404) e SELLER em reunião de colega (403)', async () => {
    const { service, findFirstMock } = createService();

    // PENDING -> 400
    findFirstMock.mockResolvedValueOnce({
      id: MEETING_ID,
      organizationId: ORG_A,
      title: 'Pendente',
      status: MeetingStatus.PENDING,
      userId: OWNER_ID,
      user: { id: OWNER_ID, name: 'Ana', email: 'ana@orga.com' },
      organization: { name: 'Org A', plan: Plan.BASIC },
      playbook: null,
      complianceScore: null,
      actionItems: [],
      scorecardResults: null,
      followUpEmail: null,
    });
    await expect(
      service.generateFollowUpEmail(MEETING_ID, MANAGER_A, {}),
    ).rejects.toThrow(BadRequestException);

    // Cross-org -> 404
    findFirstMock.mockResolvedValueOnce(null);
    await expect(
      service.generateFollowUpEmail(MEETING_ID, MANAGER_B, {}),
    ).rejects.toThrow(NotFoundException);

    // SELLER em reunião de colega -> 403
    findFirstMock.mockResolvedValueOnce({
      id: MEETING_ID,
      organizationId: ORG_A,
      title: 'Reunião do colega',
      status: MeetingStatus.COMPLETED,
      userId: OWNER_ID,
      user: { id: OWNER_ID, name: 'Ana', email: 'ana@orga.com' },
      organization: { name: 'Org A', plan: Plan.BASIC },
      playbook: null,
      complianceScore: null,
      actionItems: [],
      scorecardResults: null,
      followUpEmail: null,
    });
    await expect(
      service.generateFollowUpEmail(MEETING_ID, SELLER_A, {}),
    ).rejects.toThrow(ForbiddenException);
  });

  it('processAwsWebhook persiste transcriptSegments, objections e timestampSeconds em actionItems e emite no WebSocket', async () => {
    const { service, tx, roomEmit } = createService();
    const segments = [
      {
        startSeconds: 0,
        endSeconds: 18.5,
        speaker: 'spk_0',
        text: 'Bom dia, vamos falar sobre o orçamento do projeto.',
      },
    ];
    const objections = [
      {
        category: 'Preço / Orçamento',
        objection: 'O valor anual está acima do previsto.',
        timestampSeconds: 12,
        severity: 'HIGH' as const,
        handlingFeedback: 'Reforçar ROI em 90 dias.',
      },
    ];

    await service.processAwsWebhook({
      meetingId: MEETING_ID,
      status: MeetingStatus.COMPLETED,
      audioUrl: OWNER_AUDIO,
      complianceScore: 84,
      type: 'NEGOTIATION',
      notes: 'Resumo: Negociação de proposta',
      actionItems: [
        {
          type: ActionItemType.BUDGET,
          description: 'Enviar simulação semestral',
          timestampSeconds: 15,
        },
      ],
      transcriptSegments: segments,
      objections,
    });

    expect(tx.meeting.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          transcriptSegments: segments,
          objections,
        }),
      }),
    );
    expect(tx.actionItem.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          type: ActionItemType.BUDGET,
          description: 'Enviar simulação semestral',
          timestampSeconds: 15,
        }),
      ],
    });
    expect(roomEmit).toHaveBeenCalledWith(
      'meeting.analyzed',
      expect.objectContaining({
        objections,
        transcriptSegments: segments,
      }),
    );
  });

  it('processAwsWebhook persiste e emite os 5 blocos do Motor Comercial V2 e findOneById os retorna', async () => {
    const { service, tx, roomEmit, findFirstMock } = createService();

    const talkMetrics = {
      sellerTalkPercent: 64,
      prospectTalkPercent: 36,
      longestMonologueSeconds: 95,
      sellerQuestionsCount: 7,
      speakerMapping: { 'Speaker 0': 'Vendedor', 'Speaker 1': 'Cliente' },
    };
    const dealHealth = {
      status: 'HOT' as const,
      winProbability: 82,
      positiveSignals: ['Cliente pediu proposta formal para sexta'],
      redFlags: ['Aprovação do CFO pendente'],
      mutualActionPlan: [
        {
          step: 'Enviar minuta contratual',
          owner: 'SELLER' as const,
          dueDateText: 'sexta-feira',
        },
      ],
    };
    const coachingRewrites = [
      {
        topic: 'Defesa de Preço',
        timestampSeconds: 142,
        whatYouSaid: 'Podemos dar 15% de desconto se fechar hoje.',
        whatToSayNext:
          'Antes de falar em desconto, vamos confirmar o ROI nos primeiros 90 dias.',
        rationale: 'Ancora valor antes de ceder margem.',
      },
    ];
    const handoffAudit = {
      promises: [
        {
          category: 'PRAZO' as const,
          promise: 'Go-live em 10 dias úteis',
          timestampSeconds: 210,
          riskLevel: 'HIGH' as const,
          alertNote: 'Prazo padrão de onboarding é 15 dias úteis.',
        },
      ],
      handoffSummary:
        'Cliente prioriza integração CRM e espera go-live acelerado.',
    };
    const whatsappKit = {
      immediateFollowUp: 'Oi João! Obrigado pela conversa de hoje.',
      followUp48h: 'Oi João, conseguiu revisar a proposta com o financeiro?',
      audioScript30s: 'Fala João, passando rápido para confirmar nosso plano.',
      managerDigest: 'Deal quente (82%): proposta enviada, go-live pedido em 10d.',
    };

    await service.processAwsWebhook({
      meetingId: MEETING_ID,
      status: MeetingStatus.COMPLETED,
      audioUrl: OWNER_AUDIO,
      complianceScore: 88,
      type: 'NEGOTIATION',
      notes: 'Resumo: Negociação avançada',
      actionItems: [{ type: ActionItemType.TASK, description: 'Enviar minuta' }],
      talkMetrics,
      dealHealth,
      coachingRewrites,
      handoffAudit,
      whatsappKit,
    });

    expect(tx.meeting.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          talkMetrics,
          dealHealth,
          coachingRewrites,
          handoffAudit,
          whatsappKit,
        }),
      }),
    );
    expect(roomEmit).toHaveBeenCalledWith(
      'meeting.analyzed',
      expect.objectContaining({
        talkMetrics,
        dealHealth,
        coachingRewrites,
        handoffAudit,
        whatsappKit,
      }),
    );

    findFirstMock.mockResolvedValueOnce({
      id: MEETING_ID,
      organizationId: ORG_A,
      title: 'Negociação V2',
      scheduledAt: new Date(),
      videoUrl: `s3://test-bucket/meetings/${OWNER_ID}/${MEETING_ID}/original.mp4`,
      audioUrl: OWNER_AUDIO,
      status: MeetingStatus.COMPLETED,
      source: 'MANUAL_UPLOAD',
      botStatus: null,
      externalMeetingUrl: null,
      userId: OWNER_ID,
      user: { id: OWNER_ID, name: 'Ana', email: 'ana@orga.com' },
      playbook: null,
      scorecardResults: null,
      followUpEmail: null,
      transcriptSegments: null,
      objections: null,
      talkMetrics,
      dealHealth,
      coachingRewrites,
      handoffAudit,
      whatsappKit,
      createdAt: new Date(),
      updatedAt: new Date(),
      complianceScore: {
        id: 'cs-1',
        score: '88.00',
        notes: 'Resumo: Negociação avançada',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      actionItems: [],
    });

    const detail = await service.findOneById(MEETING_ID, MANAGER_A);
    expect(detail.dealHealth?.status).toBe('HOT');
    expect(detail.talkMetrics?.sellerTalkPercent).toBe(64);
    expect(detail.coachingRewrites).toHaveLength(1);
    expect(detail.handoffAudit?.promises[0].riskLevel).toBe('HIGH');
    expect(detail.whatsappKit?.immediateFollowUp).toContain('Oi João');
  });

  it('generateFollowUpEmail enriquece o prompt do Bedrock com objeções, promessas de handoff e trechos da transcrição', async () => {
    const { service, findFirstMock, bedrockSendMock } = createService();

    findFirstMock.mockResolvedValueOnce({
      id: MEETING_ID,
      organizationId: ORG_A,
      title: 'Negociação Enterprise',
      status: MeetingStatus.COMPLETED,
      userId: OWNER_ID,
      user: { id: OWNER_ID, name: 'Ana Gestora', email: 'ana@orga.com' },
      organization: { name: 'Org A', plan: Plan.ENTERPRISE },
      playbook: null,
      complianceScore: { score: '86.00', notes: 'Resumo: Cliente avaliando ROI' },
      actionItems: [
        { type: ActionItemType.TASK, description: 'Enviar proposta formal' },
      ],
      scorecardResults: null,
      followUpEmail: null,
      objections: [
        {
          category: 'Preço / Orçamento',
          objection: 'Valor anual acima do budget do Q4',
          severity: 'HIGH',
          handlingFeedback: 'Apresentar parcelamento semestral.',
        },
      ],
      handoffAudit: {
        promises: [
          {
            category: 'INTEGRACAO_TECNICA',
            promise: 'Conector nativo com HubSpot incluso',
            riskLevel: 'MEDIUM',
            alertNote: 'Validar escopo com Engenharia.',
          },
        ],
        handoffSummary: 'Cliente usa HubSpot.',
      },
      transcriptSegments: [
        {
          startSeconds: 12,
          endSeconds: 20,
          speaker: 'Speaker 1',
          text: 'Precisamos fechar até sexta-feira para entrar no Q4.',
        },
      ],
    });

    await service.generateFollowUpEmail(MEETING_ID, MANAGER_A, {
      tone: 'EXECUTIVE',
    });

    expect(bedrockSendMock).toHaveBeenCalledTimes(1);
    const cmd = bedrockSendMock.mock.calls[0][0] as ConverseCommand;
    expect(cmd.input.modelId).toBe(
      'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
    );
    const sentPrompt =
      cmd.input.messages?.[0]?.content?.[0] &&
      'text' in cmd.input.messages[0].content[0]
        ? (cmd.input.messages[0].content[0].text ?? '')
        : '';
    expect(sentPrompt).toContain('Valor anual acima do budget do Q4');
    expect(sentPrompt).toContain('Conector nativo com HubSpot incluso');
    expect(sentPrompt).toContain(
      'Precisamos fechar até sexta-feira para entrar no Q4.',
    );
  });

  it('removeById executa exclusão em cascata no S3 (ListObjectsV2 + DeleteObjects) e valida isolamento RBAC/Tenant', async () => {
    const { service, findFirstMock, prisma } = createService();
    const deleteMeetingMock = vi.fn().mockResolvedValue({ id: MEETING_ID });
    (prisma.meeting as unknown as { delete: typeof deleteMeetingMock }).delete =
      deleteMeetingMock;

    const s3SendMock = vi
      .fn()
      .mockResolvedValueOnce({
        Contents: [
          { Key: `meetings/${OWNER_ID}/${MEETING_ID}/original.mp4` },
          { Key: `meetings/${OWNER_ID}/${MEETING_ID}/audio.mp3` },
        ],
      })
      .mockResolvedValueOnce({});
    (service as unknown as { s3: { send: typeof s3SendMock } }).s3 = {
      send: s3SendMock,
    };

    // SELLER tentando excluir reunião de outro colega -> 403
    findFirstMock.mockResolvedValueOnce({ id: MEETING_ID, userId: OWNER_ID });
    await expect(service.removeById(MEETING_ID, SELLER_A)).rejects.toThrow(
      ForbiddenException,
    );

    // MANAGER da mesma org -> limpa S3 e remove no banco
    findFirstMock.mockResolvedValueOnce({ id: MEETING_ID, userId: OWNER_ID });
    const res = await service.removeById(MEETING_ID, MANAGER_A);
    expect(res).toEqual({ deleted: true, s3ObjectsDeleted: 2 });
    expect(s3SendMock).toHaveBeenCalledTimes(2);
    expect(deleteMeetingMock).toHaveBeenCalledWith({
      where: { id: MEETING_ID },
    });
  });

  it('createUploadUrl Áudio-First gera chave audio.ogg (bypass FFmpeg), exige consentimento e valida MIME/tamanho', async () => {
    const { service, prisma } = createService();
    (
      prisma.user.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      id: OWNER_ID,
      organizationId: ORG_A,
      plan: Plan.GROWTH,
      organization: { plan: Plan.GROWTH },
    });
    (prisma.meeting.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: MEETING_ID,
    });

    // Sem consentimento -> 400
    await expect(
      service.createUploadUrl(MANAGER_A, {
        title: 'Áudio WhatsApp',
        fileSize: 1024 * 500,
        mediaType: 'AUDIO',
        contentType: 'audio/ogg',
        source: 'WHATSAPP_AUDIO',
        recordingConsentConfirmed: false,
      }),
    ).rejects.toThrow(BadRequestException);

    // MIME inválido -> 400
    await expect(
      service.createUploadUrl(MANAGER_A, {
        title: 'Áudio Inválido',
        fileSize: 1024 * 500,
        mediaType: 'AUDIO',
        contentType: 'audio/flac',
        recordingConsentConfirmed: true,
      }),
    ).rejects.toThrow(BadRequestException);

    // Acima de 200MB -> 400
    await expect(
      service.createUploadUrl(MANAGER_A, {
        title: 'Áudio Gigante',
        fileSize: 205 * 1024 * 1024,
        mediaType: 'AUDIO',
        contentType: 'audio/ogg',
        recordingConsentConfirmed: true,
      }),
    ).rejects.toThrow(BadRequestException);

    // Áudio válido (.ogg) -> meetings/{uid}/{mid}/audio.ogg + requiresConfirmDispatch=true
    const res = await service.createUploadUrl(MANAGER_A, {
      title: 'Áudio WhatsApp Cliente',
      fileSize: 1024 * 500,
      mediaType: 'AUDIO',
      contentType: 'audio/ogg',
      source: 'WHATSAPP_AUDIO',
      recordingConsentConfirmed: true,
    });
    expect(res.mediaType).toBe('AUDIO');
    expect(res.requiresConfirmDispatch).toBe(true);
    expect(res.mediaS3Key).toMatch(/^meetings\/.+\/audio\.ogg$/);
    expect(res.mediaS3Key).not.toContain('original.mp4');
  });

  it('confirmAudioUpload valida HeadObject no S3, envia mensagem SQS, é idempotente e respeita RBAC', async () => {
    const { service, findFirstMock, prisma } = createService();
    const s3SendMock = vi.fn().mockResolvedValue({ ContentLength: 204800 });
    const sqsSendMock = vi.fn().mockResolvedValue({ MessageId: 'sqs-msg-1' });
    const updateMeetingMock = vi.fn().mockResolvedValue({});

    (service as unknown as { s3: { send: typeof s3SendMock } }).s3 = {
      send: s3SendMock,
    };
    (service as unknown as { sqs: { send: typeof sqsSendMock } }).sqs = {
      send: sqsSendMock,
    };
    (
      service as unknown as { sqsAudioQueueUrl: string }
    ).sqsAudioQueueUrl = 'https://sqs.us-east-2.amazonaws.com/123/audio-queue';
    (prisma.meeting as unknown as { update: typeof updateMeetingMock }).update =
      updateMeetingMock;

    // SELLER tentando confirmar áudio de colega -> 403
    findFirstMock.mockResolvedValueOnce({
      id: MEETING_ID,
      userId: OWNER_ID,
      organizationId: ORG_A,
      status: MeetingStatus.PENDING,
      mediaType: 'AUDIO',
      mediaMimeType: 'audio/ogg',
      mediaS3Key: `meetings/${OWNER_ID}/${MEETING_ID}/audio.ogg`,
      playbookId: null,
      organization: { plan: Plan.GROWTH },
    });
    await expect(
      service.confirmAudioUpload(MEETING_ID, SELLER_A),
    ).rejects.toThrow(ForbiddenException);

    // MANAGER confirma -> HeadObject + SendMessage SQS + status ANALYZING
    findFirstMock.mockResolvedValueOnce({
      id: MEETING_ID,
      userId: OWNER_ID,
      organizationId: ORG_A,
      status: MeetingStatus.PENDING,
      mediaType: 'AUDIO',
      mediaMimeType: 'audio/ogg',
      mediaS3Key: `meetings/${OWNER_ID}/${MEETING_ID}/audio.ogg`,
      playbookId: null,
      organization: { plan: Plan.GROWTH },
    });
    const confirmed = await service.confirmAudioUpload(MEETING_ID, MANAGER_A);
    expect(confirmed).toEqual({
      meetingId: MEETING_ID,
      dispatched: true,
      messageId: 'sqs-msg-1',
    });
    expect(s3SendMock).toHaveBeenCalledTimes(1);
    expect(sqsSendMock).toHaveBeenCalledTimes(1);
    expect(updateMeetingMock).toHaveBeenCalledWith({
      where: { id: MEETING_ID },
      data: { status: MeetingStatus.ANALYZING },
    });

    // Idempotência: se já ANALYZING, não reenvia para SQS
    findFirstMock.mockResolvedValueOnce({
      id: MEETING_ID,
      userId: OWNER_ID,
      organizationId: ORG_A,
      status: MeetingStatus.ANALYZING,
      mediaType: 'AUDIO',
      mediaMimeType: 'audio/ogg',
      mediaS3Key: `meetings/${OWNER_ID}/${MEETING_ID}/audio.ogg`,
      playbookId: null,
      organization: { plan: Plan.GROWTH },
    });
    const idem = await service.confirmAudioUpload(MEETING_ID, MANAGER_A);
    expect(idem).toEqual({
      meetingId: MEETING_ID,
      dispatched: true,
      alreadyDispatched: true,
    });
    expect(sqsSendMock).toHaveBeenCalledTimes(1);
  });
});
