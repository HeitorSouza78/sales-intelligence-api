import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  BotStatus,
  MeetingSource,
  MeetingStatus,
  Plan,
  UserRole,
} from '@prisma/client';
import { vi } from 'vitest';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import {
  decryptWebhookSecret,
  ENCRYPTED_SECRET_PREFIX,
  parseEncryptionKey,
} from '../integrations/secret-crypto.js';
import type { DnsLookupFn } from '../integrations/ssrf-guard.js';
import { MeetingsGateway } from '../meetings/meetings.gateway.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  CaptureService,
  detectMeetingPlatform,
  type FetchFn,
  type S3StreamUploaderFn,
} from './capture.service.js';

const ORG_A = '00000000-0000-4000-8000-000000000001';
const USER_A_ID = 'a1a1a1a1-0000-4000-8000-000000000001';
const PLAYBOOK_ID = '55555555-5555-4555-8555-555555555555';
const MEETING_ID = '22222222-2222-4222-8222-222222222222';
const TEST_ENC_KEY_HEX =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const ACTOR_A: AuthenticatedUser = {
  id: USER_A_ID,
  organizationId: ORG_A,
  role: UserRole.MANAGER,
};

const publicDnsLookup: DnsLookupFn = vi
  .fn()
  .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);

describe('CaptureService (Captura Automática, Streaming S3, Anti-SSRF e Calendar)', () => {
  const createService = (overrides?: {
    env?: Record<string, string>;
    fetchFn?: FetchFn;
    dnsLookupFn?: DnsLookupFn;
    s3Uploader?: S3StreamUploaderFn;
  }) => {
    const envMap: Record<string, string> = {
      S3_BUCKET_NAME: 'test-bucket',
      AWS_REGION: 'us-east-2',
      WEBHOOK_ENCRYPTION_KEY: TEST_ENC_KEY_HEX,
      RECALL_API_KEY: 'recall-test-key',
      RECALL_REGION: 'us-west-2',
      RECALL_WEBHOOK_SECRET: 'recall-secret-123',
      GOOGLE_CLIENT_ID: 'google-client-id',
      GOOGLE_CLIENT_SECRET: 'google-client-secret',
      GOOGLE_CALENDAR_REDIRECT_URI:
        'https://api.example.com/capture/calendar/callback',
      FRONTEND_URL: 'https://app.example.com',
      ...overrides?.env,
    };

    const config = {
      get: vi.fn((key: string) => envMap[key]),
      getOrThrow: vi.fn((key: string) => {
        if (!(key in envMap)) throw new Error(`Missing env ${key}`);
        return envMap[key];
      }),
    } as unknown as ConfigService;

    const userFindUniqueMock = vi.fn().mockResolvedValue({
      id: USER_A_ID,
      organizationId: ORG_A,
      plan: Plan.ENTERPRISE,
      organization: { plan: Plan.ENTERPRISE },
    });
    const playbookFindFirstMock = vi
      .fn()
      .mockResolvedValue({ id: PLAYBOOK_ID, name: 'SPIN Discovery' });
    const meetingCreateMock = vi.fn().mockResolvedValue({});
    const meetingFindUniqueMock = vi.fn().mockResolvedValue({
      id: MEETING_ID,
      userId: USER_A_ID,
      organizationId: ORG_A,
      status: MeetingStatus.PENDING,
      botStatus: BotStatus.SCHEDULED,
      playbookId: PLAYBOOK_ID,
      organization: { plan: Plan.ENTERPRISE },
    });
    const meetingUpdateMock = vi.fn().mockResolvedValue({});
    const calendarUpsertMock = vi.fn().mockResolvedValue({});
    const calendarFindUniqueMock = vi.fn().mockResolvedValue(null);
    const calendarFindFirstMock = vi.fn().mockResolvedValue(null);
    const calendarUpdateMock = vi.fn().mockResolvedValue({});
    const calendarDeleteManyMock = vi.fn().mockResolvedValue({ count: 1 });

    const prisma = {
      user: { findUnique: userFindUniqueMock },
      playbook: { findFirst: playbookFindFirstMock },
      meeting: {
        create: meetingCreateMock,
        findUnique: meetingFindUniqueMock,
        findFirst: vi.fn().mockResolvedValue(null),
        update: meetingUpdateMock,
      },
      calendarConnection: {
        upsert: calendarUpsertMock,
        findUnique: calendarFindUniqueMock,
        findFirst: calendarFindFirstMock,
        update: calendarUpdateMock,
        deleteMany: calendarDeleteManyMock,
      },
    } as unknown as PrismaService;

    const emitBotStatusMock = vi.fn();
    const gateway = {
      emitBotStatus: emitBotStatusMock,
    } as unknown as MeetingsGateway;

    const jwtSignMock = vi.fn().mockReturnValue('signed-oauth-state');
    const jwtVerifyMock = vi.fn().mockResolvedValue({
      sub: USER_A_ID,
      orgId: ORG_A,
      purpose: 'google_calendar_oauth',
    });
    const jwtService = {
      sign: jwtSignMock,
      verifyAsync: jwtVerifyMock,
    } as unknown as JwtService;

    const defaultFetch: FetchFn = vi.fn(async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([0, 1, 2, 3]));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'video/mp4' },
      });
    });

    const s3UploaderMock = vi.fn<S3StreamUploaderFn>().mockResolvedValue();

    const service = new CaptureService(
      prisma,
      gateway,
      jwtService,
      config,
      overrides?.fetchFn ?? defaultFetch,
      overrides?.dnsLookupFn ?? publicDnsLookup,
      overrides?.s3Uploader ?? s3UploaderMock,
    );

    return {
      service,
      userFindUniqueMock,
      playbookFindFirstMock,
      meetingCreateMock,
      meetingFindUniqueMock,
      meetingUpdateMock,
      calendarUpsertMock,
      calendarFindFirstMock,
      emitBotStatusMock,
      s3UploaderMock,
    };
  };

  it('detectMeetingPlatform identifica Google Meet, Zoom e Teams e rejeita URLs inválidas/HTTP', () => {
    expect(detectMeetingPlatform('https://meet.google.com/abc-defg-hij')).toBe(
      MeetingSource.BOT_MEET,
    );
    expect(detectMeetingPlatform('https://us02web.zoom.us/j/123456789')).toBe(
      MeetingSource.BOT_ZOOM,
    );
    expect(
      detectMeetingPlatform('https://teams.microsoft.com/l/meetup-join/xyz'),
    ).toBe(MeetingSource.BOT_TEAMS);
    expect(detectMeetingPlatform('https://teams.live.com/meet/999')).toBe(
      MeetingSource.BOT_TEAMS,
    );

    expect(() =>
      detectMeetingPlatform('http://meet.google.com/abc-defg-hij'),
    ).toThrow(BadRequestException);
    expect(() => detectMeetingPlatform('https://youtube.com/watch?v=1')).toThrow(
      BadRequestException,
    );
  });

  it('bloqueia SSRF em URLs internas/privadas/metadata em ingestRecordingToS3 e importFromUrl', async () => {
    const { service } = createService();

    await expect(
      service.ingestRecordingToS3({
        recordingUrl: 'http://127.0.0.1:3000/video.mp4',
        userId: USER_A_ID,
        meetingId: MEETING_ID,
        plan: Plan.BASIC,
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.importFromUrl(ACTOR_A, {
        recordingUrl: 'https://169.254.169.254/latest/meta-data/',
        title: 'Tentativa SSRF',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.importFromUrl(ACTOR_A, {
        recordingUrl: 'https://localhost/video.mp4',
        title: 'Localhost SSRF',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('ingestRecordingToS3 faz streaming para o prefixo S3 exato com x-amz-meta-plan e x-amz-meta-playbook-id', async () => {
    const { service, s3UploaderMock } = createService();

    const res = await service.ingestRecordingToS3({
      recordingUrl: 'https://cdn.example.com/recordings/call-1.mp4',
      userId: USER_A_ID,
      meetingId: MEETING_ID,
      plan: Plan.ENTERPRISE,
      playbookId: PLAYBOOK_ID,
    });

    expect(res.key).toBe(`meetings/${USER_A_ID}/${MEETING_ID}/original.mp4`);
    expect(res.s3Uri).toBe(
      `s3://test-bucket/meetings/${USER_A_ID}/${MEETING_ID}/original.mp4`,
    );
    expect(s3UploaderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        bucket: 'test-bucket',
        key: `meetings/${USER_A_ID}/${MEETING_ID}/original.mp4`,
        contentType: 'video/mp4',
        metadata: {
          plan: 'ENTERPRISE',
          'playbook-id': PLAYBOOK_ID,
        },
      }),
    );
  });

  it('dispatchBot retorna 503 quando RECALL_API_KEY não está configurada e rejeita playbook de outra organização com 404', async () => {
    const { service: unconfigured } = createService({
      env: { RECALL_API_KEY: '' },
    });
    await expect(
      unconfigured.dispatchBot(ACTOR_A, {
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
      }),
    ).rejects.toThrow(ServiceUnavailableException);

    const { service, playbookFindFirstMock } = createService();
    playbookFindFirstMock.mockResolvedValueOnce(null);
    await expect(
      service.dispatchBot(ACTOR_A, {
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        playbookId: '99999999-9999-4999-8999-999999999999',
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('handleRecallWebhook valida segredo, emite WebSocket, respeita idempotência e ingere vídeo no evento done', async () => {
    const {
      service,
      meetingFindUniqueMock,
      meetingUpdateMock,
      emitBotStatusMock,
      s3UploaderMock,
    } = createService();

    // Segredo inválido -> 401
    await expect(
      service.handleRecallWebhook('wrong-secret', {
        data: { bot_id: 'bot-1', status: { code: 'joining_call' } },
      }),
    ).rejects.toThrow(UnauthorizedException);

    // Transição SCHEDULED -> JOINING
    const r1 = await service.handleRecallWebhook('recall-secret-123', {
      data: { bot_id: 'bot-1', status: { code: 'joining_call' } },
    });
    expect(r1).toEqual({ ok: true, botStatus: BotStatus.JOINING });
    expect(meetingUpdateMock).toHaveBeenCalledTimes(1);
    expect(emitBotStatusMock).toHaveBeenCalledWith(USER_A_ID, ORG_A, {
      meetingId: MEETING_ID,
      botStatus: BotStatus.JOINING,
      status: MeetingStatus.PENDING,
    });

    // Idempotência: entrega duplicada de JOINING é ignorada
    meetingFindUniqueMock.mockResolvedValueOnce({
      id: MEETING_ID,
      userId: USER_A_ID,
      organizationId: ORG_A,
      status: MeetingStatus.PENDING,
      botStatus: BotStatus.JOINING,
      playbookId: PLAYBOOK_ID,
      organization: { plan: Plan.ENTERPRISE },
    });
    const r2 = await service.handleRecallWebhook('recall-secret-123', {
      data: { bot_id: 'bot-1', status: { code: 'joining_call' } },
    });
    expect(r2).toEqual({
      ok: true,
      ignored: true,
      botStatus: BotStatus.JOINING,
    });
    expect(meetingUpdateMock).toHaveBeenCalledTimes(1);

    // Evento done com video_url dispara ingestRecordingToS3
    meetingFindUniqueMock.mockResolvedValueOnce({
      id: MEETING_ID,
      userId: USER_A_ID,
      organizationId: ORG_A,
      status: MeetingStatus.PENDING,
      botStatus: BotStatus.PROCESSING_RECORDING,
      playbookId: PLAYBOOK_ID,
      organization: { plan: Plan.ENTERPRISE },
    });
    const r3 = await service.handleRecallWebhook('recall-secret-123', {
      data: {
        bot_id: 'bot-1',
        status: { code: 'done' },
        video_url: 'https://cdn.example.com/bot-video.mp4',
      },
    });
    expect(r3).toEqual({ ok: true, botStatus: BotStatus.COMPLETED });

    // Aguarda microtasks da ingestão assíncrona
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(s3UploaderMock).toHaveBeenCalledTimes(1);
  });

  it('handleCalendarCallback criptografa tokens Google OAuth com AES-256-GCM e isola por organização', async () => {
    const oauthFetch: FetchFn = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(
          JSON.stringify({
            access_token: 'ya29.real-access-token',
            refresh_token: '1//real-refresh-token',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ email: 'vendedor@orga.com' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const { service, calendarUpsertMock, calendarFindFirstMock } =
      createService({ fetchFn: oauthFetch });

    const res = await service.handleCalendarCallback(
      'google-auth-code',
      'signed-oauth-state',
    );
    expect(res.email).toBe('vendedor@orga.com');
    expect(res.redirectUrl).toBe(
      'https://app.example.com/integrations?calendar=connected',
    );

    const upsertArg = calendarUpsertMock.mock.calls[0][0] as {
      create: {
        organizationId: string;
        accessTokenEnc: string;
        refreshTokenEnc: string;
      };
    };
    expect(upsertArg.create.organizationId).toBe(ORG_A);
    expect(upsertArg.create.accessTokenEnc.startsWith(ENCRYPTED_SECRET_PREFIX)).toBe(
      true,
    );
    expect(upsertArg.create.refreshTokenEnc.startsWith(ENCRYPTED_SECRET_PREFIX)).toBe(
      true,
    );

    const key = parseEncryptionKey(TEST_ENC_KEY_HEX);
    expect(decryptWebhookSecret(upsertArg.create.accessTokenEnc, key)).toBe(
      'ya29.real-access-token',
    );
    expect(decryptWebhookSecret(upsertArg.create.refreshTokenEnc, key)).toBe(
      '1//real-refresh-token',
    );

    // Isolamento: getCalendarStatus consulta sempre com userId + organizationId
    await service.getCalendarStatus(ACTOR_A);
    expect(calendarFindFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: USER_A_ID, organizationId: ORG_A },
      }),
    );
  });
});
