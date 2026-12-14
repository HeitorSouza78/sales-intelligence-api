import { randomUUID, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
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
} from '@prisma/client';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { toAwsPlanMeta } from '../billing/plan-catalog.js';
import { QuotaService } from '../billing/quota.service.js';
import {
  decryptWebhookSecret,
  encryptWebhookSecret,
  parseEncryptionKey,
} from '../integrations/secret-crypto.js';
import {
  assertSafeWebhookUrl,
  type DnsLookupFn,
} from '../integrations/ssrf-guard.js';
import { MeetingsGateway } from '../meetings/meetings.gateway.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  type AutoJoinMode,
  DispatchBotDto,
  ImportUrlDto,
  UpdateCalendarPreferencesDto,
} from './dto/capture.dto.js';

export type FetchFn = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export type S3StreamUploaderFn = (params: {
  bucket: string;
  key: string;
  body: Readable;
  contentType: string;
  metadata: Record<string, string>;
}) => Promise<void>;

export interface CalendarEventPreview {
  externalEventId: string;
  title: string;
  meetingUrl: string;
  platform: MeetingSource;
  startTime: string;
  endTime: string | null;
  hasExternalAttendees: boolean;
  alreadyScheduled: boolean;
  meetingId: string | null;
}

export interface CalendarStatusResponse {
  googleConfigured: boolean;
  recallConfigured: boolean;
  connected: boolean;
  connection: {
    id: string;
    provider: string;
    email: string;
    autoJoinMode: AutoJoinMode;
    defaultPlaybookId: string | null;
    isActive: boolean;
    lastSyncedAt: Date | null;
  } | null;
}

export interface CalendarSyncResponse {
  syncedAt: string;
  autoScheduledCount: number;
  events: CalendarEventPreview[];
}

export interface DispatchedBotResponse {
  meetingId: string;
  title: string;
  source: MeetingSource;
  status: MeetingStatus;
  botStatus: BotStatus;
  externalBotId: string;
  externalMeetingUrl: string;
  playbookId: string | null;
  playbookName: string | null;
  scheduledAt: Date;
}

export interface ImportedUrlResponse {
  meetingId: string;
  title: string;
  source: MeetingSource;
  status: MeetingStatus;
  externalMeetingUrl: string;
  playbookId: string | null;
}

interface CalendarOAuthStatePayload {
  sub: string;
  orgId: string;
  purpose: 'google_calendar_oauth';
}

interface RecallWebhookPayload {
  event?: string;
  data?: {
    bot_id?: string;
    status?: {
      code?: string;
      sub_code?: string | null;
    };
    bot?: {
      id?: string;
      video_url?: string | null;
      media_shortcuts?: {
        video_mixed?: {
          data?: {
            download_url?: string | null;
          };
        };
      };
    };
    video_url?: string | null;
    recording_url?: string | null;
  };
}

interface GoogleCalendarEventRaw {
  id?: string;
  summary?: string;
  description?: string;
  location?: string;
  hangoutLink?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  attendees?: Array<{ email?: string; self?: boolean }>;
  conferenceData?: {
    entryPoints?: Array<{ uri?: string; entryPointType?: string }>;
  };
}

const ALLOWED_VIDEO_CONTENT_TYPE = 'video/mp4';
const MEETING_URL_REGEX =
  /https:\/\/(?:meet\.google\.com\/[a-z0-9-]+|(?:[\w-]+\.)?zoom\.us\/j\/\d[^\s"<>]*|teams\.(?:microsoft|live)\.com\/[^\s"<>]+)/i;

export function detectMeetingPlatform(rawUrl: string): MeetingSource {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new BadRequestException(
      'Link da reunião inválido. Informe uma URL HTTPS do Google Meet, Zoom ou Microsoft Teams.',
    );
  }

  if (parsed.protocol !== 'https:') {
    throw new BadRequestException(
      'Apenas links HTTPS do Google Meet, Zoom ou Microsoft Teams são aceitos.',
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'meet.google.com') {
    return MeetingSource.BOT_MEET;
  }
  if (host === 'zoom.us' || host.endsWith('.zoom.us')) {
    return MeetingSource.BOT_ZOOM;
  }
  if (host === 'teams.microsoft.com' || host === 'teams.live.com') {
    return MeetingSource.BOT_TEAMS;
  }

  throw new BadRequestException(
    'Plataforma não suportada. Use links do Google Meet (meet.google.com), Zoom (zoom.us) ou Microsoft Teams (teams.microsoft.com / teams.live.com).',
  );
}

function mapRecallStatusCode(code: string | undefined): BotStatus | null {
  switch ((code ?? '').toLowerCase()) {
    case 'ready':
    case 'scheduled':
      return BotStatus.SCHEDULED;
    case 'joining_call':
    case 'in_waiting_room':
      return BotStatus.JOINING;
    case 'in_call_not_recording':
    case 'in_call_recording':
      return BotStatus.IN_CALL;
    case 'call_ended':
    case 'recording_done':
    case 'processing':
      return BotStatus.PROCESSING_RECORDING;
    case 'done':
      return BotStatus.COMPLETED;
    case 'fatal':
    case 'analysis_failed':
      return BotStatus.FAILED;
    default:
      return null;
  }
}

function extractMeetingLinkFromCalendarEvent(
  event: GoogleCalendarEventRaw,
): string | null {
  if (event.hangoutLink) {
    return event.hangoutLink.trim();
  }
  const entryPoints = event.conferenceData?.entryPoints ?? [];
  for (const ep of entryPoints) {
    if (ep.uri && MEETING_URL_REGEX.test(ep.uri)) {
      return ep.uri.trim();
    }
  }
  const combinedText = `${event.location ?? ''} ${event.description ?? ''}`;
  const match = combinedText.match(MEETING_URL_REGEX);
  return match ? match[0].trim() : null;
}

@Injectable()
export class CaptureService {
  private readonly logger = new Logger(CaptureService.name);
  private readonly s3: S3Client;
  private readonly bucket: string;
  private readonly encryptionKey: Buffer;
  private readonly recallApiKey: string;
  private readonly recallRegion: string;
  private readonly recallWebhookSecret: string;
  private readonly googleClientId: string;
  private readonly googleClientSecret: string;
  private readonly googleRedirectUri: string;
  private readonly frontendUrl: string;
  private readonly fetchFn: FetchFn;
  private readonly dnsLookupFn?: DnsLookupFn;
  private readonly s3Uploader: S3StreamUploaderFn;

  constructor(
    private readonly prisma: PrismaService,
    private readonly meetingsGateway: MeetingsGateway,
    private readonly jwtService: JwtService,
    config: ConfigService,
    @Optional() fetchFn?: FetchFn,
    @Optional() dnsLookupFn?: DnsLookupFn,
    @Optional() s3Uploader?: S3StreamUploaderFn,
    @Optional() private readonly quotaService?: QuotaService,
  ) {
    this.bucket = config.getOrThrow<string>('S3_BUCKET_NAME');
    const awsRegion = config.getOrThrow<string>('AWS_REGION');
    const accessKeyId = config.get<string>('AWS_ACCESS_KEY_ID');
    const secretAccessKey = config.get<string>('AWS_SECRET_ACCESS_KEY');
    const sessionToken = config.get<string>('AWS_SESSION_TOKEN');

    this.s3 = new S3Client({
      region: awsRegion,
      ...(accessKeyId && secretAccessKey
        ? {
            credentials: {
              accessKeyId,
              secretAccessKey,
              ...(sessionToken ? { sessionToken } : {}),
            },
          }
        : {}),
    });

    this.encryptionKey = parseEncryptionKey(
      config.get<string>('WEBHOOK_ENCRYPTION_KEY'),
    );
    this.recallApiKey = (config.get<string>('RECALL_API_KEY') ?? '').trim();
    this.recallRegion =
      (config.get<string>('RECALL_REGION') ?? 'us-west-2').trim() ||
      'us-west-2';
    this.recallWebhookSecret = (
      config.get<string>('RECALL_WEBHOOK_SECRET') ?? ''
    ).trim();

    this.googleClientId = (config.get<string>('GOOGLE_CLIENT_ID') ?? '').trim();
    this.googleClientSecret = (
      config.get<string>('GOOGLE_CLIENT_SECRET') ?? ''
    ).trim();
    this.googleRedirectUri = (
      config.get<string>('GOOGLE_CALENDAR_REDIRECT_URI') ?? ''
    ).trim();
    this.frontendUrl = (
      config.get<string>('FRONTEND_URL') ?? 'http://localhost:5173'
    )
      .trim()
      .replace(/\/+$/, '');

    this.fetchFn = fetchFn ?? ((input, init) => fetch(input, init));
    this.dnsLookupFn = dnsLookupFn;
    this.s3Uploader =
      s3Uploader ??
      (async ({ bucket, key, body, contentType, metadata }) => {
        const upload = new Upload({
          client: this.s3,
          params: {
            Bucket: bucket,
            Key: key,
            Body: body,
            ContentType: contentType,
            Metadata: metadata,
          },
          partSize: 8 * 1024 * 1024,
          queueSize: 3,
        });
        await upload.done();
      });
  }

  private async assertSafeRecordingUrl(rawUrl: string): Promise<URL> {
    try {
      return await assertSafeWebhookUrl(rawUrl, this.dnsLookupFn);
    } catch (error) {
      if (error instanceof BadRequestException) {
        const msg = error.message
          .replace(/para webhooks/gi, 'para importação de gravações')
          .replace(/de webhook/gi, 'da gravação');
        throw new BadRequestException(msg);
      }
      throw error;
    }
  }

  /**
   * Helper Unificado: valida URL contra SSRF, baixa em stream e grava diretamente
   * em s3://{bucket}/meetings/{userId}/{meetingId}/original.mp4 preservando os
   * metadados x-amz-meta-plan e x-amz-meta-playbook-id.
   */
  async ingestRecordingToS3(params: {
    recordingUrl: string;
    userId: string;
    meetingId: string;
    plan: Plan;
    playbookId?: string | null;
  }): Promise<{ s3Uri: string; key: string }> {
    const safeUrl = await this.assertSafeRecordingUrl(params.recordingUrl);

    const response = await this.fetchFn(safeUrl.toString(), {
      method: 'GET',
      redirect: 'follow',
    });

    if (response.url && response.url !== safeUrl.toString()) {
      await this.assertSafeRecordingUrl(response.url);
    }

    if (!response.ok || !response.body) {
      throw new InternalServerErrorException(
        `Falha ao baixar gravação externa (HTTP ${response.status}).`,
      );
    }

    const key = `meetings/${params.userId}/${params.meetingId}/original.mp4`;
    const metadata: Record<string, string> = {
      plan: toAwsPlanMeta(params.plan),
      ...(params.playbookId ? { 'playbook-id': params.playbookId } : {}),
    };

    const nodeStream = Readable.fromWeb(
      response.body as unknown as WebReadableStream,
    );

    await this.s3Uploader({
      bucket: this.bucket,
      key,
      body: nodeStream,
      contentType: ALLOWED_VIDEO_CONTENT_TYPE,
      metadata,
    });

    const s3Uri = `s3://${this.bucket}/${key}`;
    this.logger.log(
      `[Capture S3 Stream] Gravação transferida para ${s3Uri} (plan=${metadata.plan}, playbook=${params.playbookId ?? 'none'})`,
    );
    return { s3Uri, key };
  }

  async dispatchBot(
    actor: AuthenticatedUser,
    dto: DispatchBotDto,
  ): Promise<DispatchedBotResponse> {
    if (dto.recordingConsentConfirmed === false) {
      throw new BadRequestException(
        'É obrigatório confirmar que os participantes foram avisados sobre a gravação desta reunião (LGPD).',
      );
    }
    await this.quotaService?.assertCanUseBot(actor.organizationId);
    const source = detectMeetingPlatform(dto.meetingUrl);

    if (!this.recallApiKey) {
      throw new ServiceUnavailableException(
        'O bot automático (Recall.ai) ainda não está configurado neste ambiente (RECALL_API_KEY ausente). Configure a chave no Render ou use Upload Manual MP4 / Importação por Link.',
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: {
        id: true,
        organizationId: true,
        plan: true,
        organization: { select: { plan: true } },
      },
    });
    if (!user) {
      throw new UnauthorizedException('User no longer exists');
    }

    let resolvedPlaybook: { id: string; name: string } | null = null;
    if (dto.playbookId) {
      const pb = await this.prisma.playbook.findFirst({
        where: {
          id: dto.playbookId,
          organizationId: user.organizationId,
          isActive: true,
        },
        select: { id: true, name: true },
      });
      if (!pb) {
        throw new NotFoundException(
          'Playbook não encontrado nesta organização.',
        );
      }
      resolvedPlaybook = pb;
    }

    const meetingId = randomUUID();
    const scheduledAt = dto.joinAt ? new Date(dto.joinAt) : new Date();
    const platformLabel =
      source === MeetingSource.BOT_MEET
        ? 'Google Meet'
        : source === MeetingSource.BOT_ZOOM
          ? 'Zoom'
          : 'Microsoft Teams';
    const resolvedTitle =
      dto.title?.trim() || `Reunião ${platformLabel} (${scheduledAt.toLocaleDateString('pt-BR')})`;

    const recallEndpoint = `https://${this.recallRegion}.recall.ai/api/v1/bot/`;
    const recallPayload: Record<string, unknown> = {
      meeting_url: dto.meetingUrl.trim(),
      bot_name: 'Sales Intelligence Notetaker',
      ...(dto.joinAt ? { join_at: scheduledAt.toISOString() } : {}),
    };

    const recallRes = await this.fetchFn(recallEndpoint, {
      method: 'POST',
      headers: {
        Authorization: `Token ${this.recallApiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(recallPayload),
    });

    if (!recallRes.ok) {
      const errText = await recallRes.text().catch(() => '');
      this.logger.error(
        `Falha ao despachar bot Recall.ai (HTTP ${recallRes.status}): ${errText.slice(0, 300)}`,
      );
      throw new InternalServerErrorException(
        'Não foi possível despachar o bot gravador para a reunião no momento.',
      );
    }

    const recallData = (await recallRes.json()) as { id?: string };
    const externalBotId = String(recallData.id ?? '').trim();
    if (!externalBotId) {
      throw new InternalServerErrorException(
        'Resposta inesperada do provedor de bot (externalBotId ausente).',
      );
    }

    const key = `meetings/${user.id}/${meetingId}/original.mp4`;
    await this.prisma.meeting.create({
      data: {
        id: meetingId,
        organizationId: user.organizationId,
        userId: user.id,
        title: resolvedTitle,
        ...(dto.recordingConsentConfirmed
          ? {
              recordingConsentConfirmed: true,
              recordingConsentConfirmedAt: new Date(),
            }
          : {}),
        scheduledAt,
        videoUrl: `s3://${this.bucket}/${key}`,
        status: MeetingStatus.PENDING,
        source,
        externalMeetingUrl: dto.meetingUrl.trim(),
        externalBotId,
        botStatus: BotStatus.SCHEDULED,
        ...(resolvedPlaybook ? { playbookId: resolvedPlaybook.id } : {}),
      },
    });

    return {
      meetingId,
      title: resolvedTitle,
      source,
      status: MeetingStatus.PENDING,
      botStatus: BotStatus.SCHEDULED,
      externalBotId,
      externalMeetingUrl: dto.meetingUrl.trim(),
      playbookId: resolvedPlaybook?.id ?? null,
      playbookName: resolvedPlaybook?.name ?? null,
      scheduledAt,
    };
  }

  async handleRecallWebhook(
    secretHeader: string | undefined,
    payload: RecallWebhookPayload,
  ): Promise<{ ok: boolean; ignored?: boolean; botStatus?: BotStatus }> {
    if (!this.recallWebhookSecret) {
      throw new ServiceUnavailableException(
        'RECALL_WEBHOOK_SECRET não configurado no servidor.',
      );
    }
    const provided = (secretHeader ?? '').trim();
    const expectedBuf = Buffer.from(this.recallWebhookSecret);
    const providedBuf = Buffer.from(provided);
    if (
      expectedBuf.length !== providedBuf.length ||
      !timingSafeEqual(expectedBuf, providedBuf)
    ) {
      throw new UnauthorizedException('Assinatura/segredo do webhook Recall inválido.');
    }

    const externalBotId =
      payload.data?.bot_id ?? payload.data?.bot?.id ?? undefined;
    if (!externalBotId) {
      return { ok: true, ignored: true };
    }

    const meeting = await this.prisma.meeting.findUnique({
      where: { externalBotId },
      select: {
        id: true,
        userId: true,
        organizationId: true,
        status: true,
        botStatus: true,
        playbookId: true,
        organization: { select: { plan: true } },
      },
    });

    if (!meeting) {
      return { ok: true, ignored: true };
    }

    const rawCode = payload.data?.status?.code ?? payload.event;
    const mappedStatus = mapRecallStatusCode(rawCode);
    if (!mappedStatus) {
      return { ok: true, ignored: true };
    }

    // Idempotência: se já está COMPLETED ou no mesmo botStatus, não reprocessa
    if (
      meeting.botStatus === BotStatus.COMPLETED ||
      meeting.botStatus === mappedStatus
    ) {
      return { ok: true, ignored: true, botStatus: meeting.botStatus };
    }

    const nextMeetingStatus =
      mappedStatus === BotStatus.FAILED ? MeetingStatus.FAILED : meeting.status;

    await this.prisma.meeting.update({
      where: { id: meeting.id },
      data: {
        botStatus: mappedStatus,
        ...(mappedStatus === BotStatus.FAILED
          ? { status: MeetingStatus.FAILED }
          : {}),
      },
    });

    this.meetingsGateway.emitBotStatus(meeting.userId, meeting.organizationId, {
      meetingId: meeting.id,
      botStatus: mappedStatus,
      status: nextMeetingStatus,
    });

    const videoUrl =
      payload.data?.video_url ??
      payload.data?.recording_url ??
      payload.data?.bot?.video_url ??
      payload.data?.bot?.media_shortcuts?.video_mixed?.data?.download_url ??
      null;

    if (mappedStatus === BotStatus.COMPLETED && videoUrl) {
      void this.ingestRecordingToS3({
        recordingUrl: videoUrl,
        userId: meeting.userId,
        meetingId: meeting.id,
        plan: meeting.organization.plan,
        playbookId: meeting.playbookId,
      }).catch(async (err) => {
        this.logger.error(
          `Falha ao ingerir gravação do bot ${externalBotId} para S3: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        await this.prisma.meeting
          .update({
            where: { id: meeting.id },
            data: { status: MeetingStatus.FAILED, botStatus: BotStatus.FAILED },
          })
          .catch(() => undefined);
      });
    }

    return { ok: true, botStatus: mappedStatus };
  }

  async importFromUrl(
    actor: AuthenticatedUser,
    dto: ImportUrlDto,
  ): Promise<ImportedUrlResponse> {
    if (dto.recordingConsentConfirmed === false) {
      throw new BadRequestException(
        'É obrigatório confirmar que os participantes foram avisados sobre a gravação desta reunião (LGPD).',
      );
    }
    await this.quotaService?.assertCanUploadMeeting(actor.organizationId);
    // Valida anti-SSRF sincronamente para rejeitar URLs privadas/HTTP já com 400
    await this.assertSafeRecordingUrl(dto.recordingUrl);

    const user = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: {
        id: true,
        organizationId: true,
        plan: true,
        organization: { select: { plan: true } },
      },
    });
    if (!user) {
      throw new UnauthorizedException('User no longer exists');
    }

    let resolvedPlaybookId: string | null = null;
    if (dto.playbookId) {
      const pb = await this.prisma.playbook.findFirst({
        where: {
          id: dto.playbookId,
          organizationId: user.organizationId,
          isActive: true,
        },
        select: { id: true },
      });
      if (!pb) {
        throw new NotFoundException(
          'Playbook não encontrado nesta organização.',
        );
      }
      resolvedPlaybookId = pb.id;
    }

    const meetingId = randomUUID();
    const key = `meetings/${user.id}/${meetingId}/original.mp4`;
    const resolvedPlan = user.organization?.plan ?? user.plan;

    await this.prisma.meeting.create({
      data: {
        id: meetingId,
        organizationId: user.organizationId,
        userId: user.id,
        title: dto.title.trim(),
        scheduledAt: new Date(),
        videoUrl: `s3://${this.bucket}/${key}`,
        status: MeetingStatus.PENDING,
        source: MeetingSource.EXTERNAL_URL,
        externalMeetingUrl: dto.recordingUrl.trim(),
        ...(dto.recordingConsentConfirmed
          ? {
              recordingConsentConfirmed: true,
              recordingConsentConfirmedAt: new Date(),
            }
          : {}),
        ...(resolvedPlaybookId ? { playbookId: resolvedPlaybookId } : {}),
      },
    });

    // Transfere o MP4 em stream para o S3 em segundo plano (202 Accepted)
    void this.ingestRecordingToS3({
      recordingUrl: dto.recordingUrl.trim(),
      userId: user.id,
      meetingId,
      plan: resolvedPlan,
      playbookId: resolvedPlaybookId,
    }).catch(async (err) => {
      this.logger.error(
        `Falha na importação por link (meetingId=${meetingId}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      await this.prisma.meeting
        .update({
          where: { id: meetingId },
          data: { status: MeetingStatus.FAILED },
        })
        .catch(() => undefined);
    });

    return {
      meetingId,
      title: dto.title.trim(),
      source: MeetingSource.EXTERNAL_URL,
      status: MeetingStatus.PENDING,
      externalMeetingUrl: dto.recordingUrl.trim(),
      playbookId: resolvedPlaybookId,
    };
  }

  // ─── Google Calendar OAuth & Sync ────────────────────────────────────────

  getCalendarAuthUrl(actor: AuthenticatedUser): { authUrl: string } {
    if (
      !this.googleClientId ||
      !this.googleClientSecret ||
      !this.googleRedirectUri
    ) {
      throw new ServiceUnavailableException(
        'Integração com Google Calendar não configurada neste ambiente. Defina GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET e GOOGLE_CALENDAR_REDIRECT_URI.',
      );
    }

    const state = this.jwtService.sign<CalendarOAuthStatePayload>(
      {
        sub: actor.id,
        orgId: actor.organizationId,
        purpose: 'google_calendar_oauth',
      },
      { expiresIn: '10m' },
    );

    const params = new URLSearchParams({
      client_id: this.googleClientId,
      redirect_uri: this.googleRedirectUri,
      response_type: 'code',
      scope:
        'https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/userinfo.email',
      access_type: 'offline',
      prompt: 'consent',
      state,
    });

    return {
      authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
    };
  }

  async handleCalendarCallback(
    code: string,
    state: string,
  ): Promise<{ redirectUrl: string; email: string }> {
    if (
      !this.googleClientId ||
      !this.googleClientSecret ||
      !this.googleRedirectUri
    ) {
      throw new ServiceUnavailableException(
        'Integração com Google Calendar não configurada neste ambiente.',
      );
    }

    let payload: CalendarOAuthStatePayload;
    try {
      payload = await this.jwtService.verifyAsync<CalendarOAuthStatePayload>(
        state,
      );
      if (payload.purpose !== 'google_calendar_oauth' || !payload.sub) {
        throw new Error('invalid state');
      }
    } catch {
      throw new BadRequestException(
        'Parâmetro state do OAuth Google Calendar inválido ou expirado.',
      );
    }

    const tokenRes = await this.fetchFn(
      'https://oauth2.googleapis.com/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: this.googleClientId,
          client_secret: this.googleClientSecret,
          redirect_uri: this.googleRedirectUri,
          grant_type: 'authorization_code',
        }).toString(),
      },
    );

    if (!tokenRes.ok) {
      throw new BadRequestException(
        'Não foi possível trocar o código OAuth do Google Calendar.',
      );
    }

    const tokenData = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };

    if (!tokenData.access_token) {
      throw new BadRequestException('Google não retornou access_token.');
    }

    const userInfoRes = await this.fetchFn(
      'https://www.googleapis.com/oauth2/v2/userinfo',
      {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      },
    );
    const userInfo = userInfoRes.ok
      ? ((await userInfoRes.json()) as { email?: string })
      : {};
    const email = (userInfo.email ?? 'google-calendar@conectado').toLowerCase();

    const existing = await this.prisma.calendarConnection.findUnique({
      where: { userId: payload.sub },
      select: { refreshTokenEnc: true },
    });

    const accessTokenEnc = encryptWebhookSecret(
      tokenData.access_token,
      this.encryptionKey,
    );
    const refreshTokenEnc = tokenData.refresh_token
      ? encryptWebhookSecret(tokenData.refresh_token, this.encryptionKey)
      : (existing?.refreshTokenEnc ?? accessTokenEnc);

    const expiresAt = new Date(
      Date.now() + (tokenData.expires_in ?? 3600) * 1000,
    );

    await this.prisma.calendarConnection.upsert({
      where: { userId: payload.sub },
      create: {
        userId: payload.sub,
        organizationId: payload.orgId,
        provider: 'GOOGLE',
        email,
        accessTokenEnc,
        refreshTokenEnc,
        expiresAt,
        autoJoinMode: 'EXTERNAL_ONLY',
        isActive: true,
      },
      update: {
        email,
        accessTokenEnc,
        refreshTokenEnc,
        expiresAt,
        isActive: true,
      },
    });

    return {
      redirectUrl: `${this.frontendUrl}/integrations?calendar=connected`,
      email,
    };
  }

  async getCalendarStatus(
    actor: AuthenticatedUser,
  ): Promise<CalendarStatusResponse> {
    const conn = await this.prisma.calendarConnection.findFirst({
      where: { userId: actor.id, organizationId: actor.organizationId },
      select: {
        id: true,
        provider: true,
        email: true,
        autoJoinMode: true,
        defaultPlaybookId: true,
        isActive: true,
        lastSyncedAt: true,
      },
    });

    return {
      googleConfigured: Boolean(
        this.googleClientId &&
          this.googleClientSecret &&
          this.googleRedirectUri,
      ),
      recallConfigured: Boolean(this.recallApiKey),
      connected: Boolean(conn),
      connection: conn
        ? {
            ...conn,
            autoJoinMode: conn.autoJoinMode as AutoJoinMode,
          }
        : null,
    };
  }

  async updateCalendarPreferences(
    actor: AuthenticatedUser,
    dto: UpdateCalendarPreferencesDto,
  ): Promise<CalendarStatusResponse> {
    const conn = await this.prisma.calendarConnection.findFirst({
      where: { userId: actor.id, organizationId: actor.organizationId },
      select: { id: true },
    });
    if (!conn) {
      throw new NotFoundException('Nenhuma agenda conectada para este usuário.');
    }

    if (dto.defaultPlaybookId) {
      const pb = await this.prisma.playbook.findFirst({
        where: {
          id: dto.defaultPlaybookId,
          organizationId: actor.organizationId,
          isActive: true,
        },
        select: { id: true },
      });
      if (!pb) {
        throw new NotFoundException(
          'Playbook padrão não encontrado nesta organização.',
        );
      }
    }

    await this.prisma.calendarConnection.update({
      where: { id: conn.id },
      data: {
        ...(dto.autoJoinMode !== undefined
          ? { autoJoinMode: dto.autoJoinMode }
          : {}),
        ...(dto.defaultPlaybookId !== undefined
          ? { defaultPlaybookId: dto.defaultPlaybookId }
          : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });

    return this.getCalendarStatus(actor);
  }

  async disconnectCalendar(actor: AuthenticatedUser): Promise<void> {
    await this.prisma.calendarConnection.deleteMany({
      where: { userId: actor.id, organizationId: actor.organizationId },
    });
  }

  async syncCalendar(actor: AuthenticatedUser): Promise<CalendarSyncResponse> {
    await this.quotaService?.assertCanUseCalendar(actor.organizationId);
    const conn = await this.prisma.calendarConnection.findFirst({
      where: { userId: actor.id, organizationId: actor.organizationId },
    });
    if (!conn) {
      throw new NotFoundException('Nenhuma agenda conectada para sincronizar.');
    }

    let accessToken = decryptWebhookSecret(
      conn.accessTokenEnc,
      this.encryptionKey,
    );

    if (conn.expiresAt.getTime() <= Date.now() + 60_000 && this.googleClientId) {
      const refreshToken = decryptWebhookSecret(
        conn.refreshTokenEnc,
        this.encryptionKey,
      );
      const refreshRes = await this.fetchFn(
        'https://oauth2.googleapis.com/token',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: this.googleClientId,
            client_secret: this.googleClientSecret,
            refresh_token: refreshToken,
            grant_type: 'refresh_token',
          }).toString(),
        },
      );
      if (refreshRes.ok) {
        const refreshed = (await refreshRes.json()) as {
          access_token?: string;
          expires_in?: number;
        };
        if (refreshed.access_token) {
          accessToken = refreshed.access_token;
          await this.prisma.calendarConnection.update({
            where: { id: conn.id },
            data: {
              accessTokenEnc: encryptWebhookSecret(
                accessToken,
                this.encryptionKey,
              ),
              expiresAt: new Date(
                Date.now() + (refreshed.expires_in ?? 3600) * 1000,
              ),
            },
          });
        }
      }
    }

    const now = new Date();
    const in24h = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const params = new URLSearchParams({
      timeMin: now.toISOString(),
      timeMax: in24h.toISOString(),
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '30',
    });

    const calRes = await this.fetchFn(
      `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params.toString()}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      },
    );

    if (!calRes.ok) {
      throw new InternalServerErrorException(
        'Não foi possível consultar os eventos do Google Calendar.',
      );
    }

    const calJson = (await calRes.json()) as {
      items?: GoogleCalendarEventRaw[];
    };
    const rawEvents = calJson.items ?? [];
    const ownerDomain = conn.email.split('@')[1]?.toLowerCase() ?? '';

    const events: CalendarEventPreview[] = [];
    let autoScheduledCount = 0;

    for (const ev of rawEvents) {
      const link = extractMeetingLinkFromCalendarEvent(ev);
      if (!link) continue;

      let platform: MeetingSource;
      try {
        platform = detectMeetingPlatform(link);
      } catch {
        continue;
      }

      const startIso = ev.start?.dateTime ?? ev.start?.date ?? now.toISOString();
      const startDate = new Date(startIso);
      const endIso = ev.end?.dateTime ?? ev.end?.date ?? null;

      const attendees = ev.attendees ?? [];
      const hasExternalAttendees = attendees.some((att) => {
        if (!att.email || att.self) return false;
        const domain = att.email.split('@')[1]?.toLowerCase() ?? '';
        return Boolean(domain && ownerDomain && domain !== ownerDomain);
      });

      const windowStart = new Date(startDate.getTime() - 2 * 60 * 60 * 1000);
      const windowEnd = new Date(startDate.getTime() + 2 * 60 * 60 * 1000);

      const existingMeeting = await this.prisma.meeting.findFirst({
        where: {
          organizationId: actor.organizationId,
          userId: actor.id,
          externalMeetingUrl: link,
          scheduledAt: { gte: windowStart, lte: windowEnd },
        },
        select: { id: true },
      });

      let scheduledMeetingId = existingMeeting?.id ?? null;

      const shouldAutoJoin =
        conn.isActive &&
        !scheduledMeetingId &&
        this.recallApiKey.length > 0 &&
        (conn.autoJoinMode === 'ALL_WITH_LINK' ||
          (conn.autoJoinMode === 'EXTERNAL_ONLY' && hasExternalAttendees));

      if (shouldAutoJoin) {
        try {
          const dispatched = await this.dispatchBot(actor, {
            meetingUrl: link,
            title: ev.summary?.trim() || undefined,
            playbookId: conn.defaultPlaybookId ?? undefined,
            joinAt: startDate.toISOString(),
          });
          scheduledMeetingId = dispatched.meetingId;
          autoScheduledCount += 1;
        } catch (err) {
          this.logger.warn(
            `Falha ao agendar bot automático para evento ${ev.id ?? link}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }

      events.push({
        externalEventId: ev.id ?? randomUUID(),
        title: ev.summary?.trim() || 'Reunião sem título',
        meetingUrl: link,
        platform,
        startTime: startDate.toISOString(),
        endTime: endIso,
        hasExternalAttendees,
        alreadyScheduled: Boolean(scheduledMeetingId),
        meetingId: scheduledMeetingId,
      });
    }

    const syncedAt = new Date();
    await this.prisma.calendarConnection.update({
      where: { id: conn.id },
      data: { lastSyncedAt: syncedAt },
    });

    return {
      syncedAt: syncedAt.toISOString(),
      autoScheduledCount,
      events,
    };
  }
}
