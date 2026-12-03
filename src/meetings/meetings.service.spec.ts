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

    const prisma = {
      user: {
        findUnique: userFindUniqueMock,
        findFirst: userFindFirstMock,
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

    const dispatchForMeetingMock = vi.fn().mockResolvedValue(undefined);
    const webhooksService = {
      dispatchForMeeting: dispatchForMeetingMock,
    } as unknown as WebhooksService;

    const service = new MeetingsService(prisma, gateway, config, webhooksService);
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
      findManyMock,
      findFirstMock,
      serverTo,
      roomEmit,
      serverEmit,
      dispatchForMeetingMock,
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
        where: { organizationId: ORG_A, userId: COLLEAGUE_SELLER_ID },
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
        where: { organizationId: ORG_A, userId: COLLEAGUE_SELLER_ID },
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

  it('webhook salva, emite para sala do dono + gestores da organização e dispara webhooks da organização', async () => {
    const {
      service,
      serverTo,
      roomEmit,
      serverEmit,
      dispatchForMeetingMock,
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
    expect(dispatchForMeetingMock).toHaveBeenCalledWith(
      ORG_A,
      expect.objectContaining({ id: MEETING_ID, complianceScore: 90 }),
    );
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

  it('idempotência (at-least-once SQS): entrega duplicada não duplica actionItems nem re-dispara webhooks', async () => {
    const { service, tx, roomEmit, dispatchForMeetingMock } = createService();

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
    expect(dispatchForMeetingMock).toHaveBeenCalledTimes(1);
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

  it('outbound webhooks: erro de rede no disparo externo não falha o webhook da AWS', async () => {
    const { service, dispatchForMeetingMock } = createService();
    dispatchForMeetingMock.mockRejectedValueOnce(
      new Error('Simulated network failure'),
    );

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
    expect(dispatchForMeetingMock).toHaveBeenCalledTimes(1);
  });
});
