import { randomUUID } from 'node:crypto';
import {
  BedrockRuntimeClient,
  ConverseCommand,
} from '@aws-sdk/client-bedrock-runtime';
import {
  CopyObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  BadRequestException,
  ForbiddenException,
  GoneException,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ActionsService } from '../actions/actions.service.js';
import {
  ActionItemType,
  BotStatus,
  CaseAuditAction,
  MediaRetentionPolicy,
  MediaType,
  MeetingSource,
  MeetingStatus,
  Prisma,
  ProposedActionStatus,
  ProposedActionType,
  UsageEventType,
  UserRole,
} from '@prisma/client';
import type { Request } from 'express';
import { SemanticMemoryService } from '../briefings/semantic-memory.service.js';
import { CaseAccessService } from '../cases/case-access.service.js';
import type { LinkMeetingCaseDto } from '../cases/dto/cases.dto.js';
import { MediaRetentionWorker } from '../cases/media-retention.worker.js';
import {
  deriveEvidentiaryWeight,
  formatSpeakerChunkPrefix,
  isValidSpeakerLegalRole,
  parseSpeakerLabels,
  type SpeakerLabelsMap,
} from '../cases/speaker-roles.constants.js';
import {
  computeSpeakerProgress,
  extractSpeakerSamples,
  type ForensicTranscriptSegment,
  normalizeTranscriptSegments,
  type SpeakerSampleSummary,
} from '../cases/speaker-samples.util.js';
import type {
  ReviewCitationDto,
  UpdateSpeakersDto,
  UpdateTranscriptSegmentDto,
} from './dto/hearing-review.dto.js';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { toAwsPlanMeta } from '../billing/plan-catalog.js';
import { QuotaService } from '../billing/quota.service.js';
import { UsageLedgerService } from '../billing/usage-ledger.service.js';
import { WebhookOutboxWorker } from '../integrations/webhook-outbox.worker.js';
import { WebhooksService } from '../integrations/webhooks.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  type AiTelemetryDto,
  AwsWebhookDto,
  type CoachingRewriteDto,
  type DealHealthDto,
  type HandoffAuditDto,
  type ObjectionItemDto,
  type ScorecardCriterionResultDto,
  type TalkMetricsDto,
  type TranscriptSegmentDto,
  type WhatsappKitDto,
} from './dto/aws-webhook.dto.js';
import {
  ALLOWED_AUDIO_MIME_TO_EXT,
  ALLOWED_VIDEO_MIME_TO_EXT,
  type ConfirmAudioUploadResponse,
  CreateUploadUrlDto,
  MAX_AUDIO_FILE_SIZE_BYTES,
  MAX_FILE_SIZE_BYTES,
  UploadUrlResponse,
} from './dto/create-upload-url.dto.js';
import {
  type FollowUpTone,
  GenerateFollowUpEmailDto,
} from './dto/follow-up-email.dto.js';
import { MeetingsGateway } from './meetings.gateway.js';

const ALLOWED_CONTENT_TYPE = 'video/mp4';
const PRESIGNED_URL_TTL_SECONDS = 15 * 60;
const MAX_READ_PRESIGNED_URL_TTL_SECONDS = 300; // 5 minutos máximo para leitura de mídia S3

function resolveReadPresignedUrlTtlSeconds(raw?: string): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return MAX_READ_PRESIGNED_URL_TTL_SECONDS;
  }
  return Math.min(
    MAX_READ_PRESIGNED_URL_TTL_SECONDS,
    Math.max(30, Math.floor(parsed)),
  );
}
export const STALE_PENDING_THRESHOLD_MS = 30 * 60 * 1000; // 30 minutos
const STALE_SWEEP_INTERVAL_MS = 10 * 60 * 1000; // 10 minutos
const DEFAULT_PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 50;

export interface MeetingOwnerSummary {
  id: string;
  name: string;
  email: string;
}

export interface MeetingListItem {
  id: string;
  title: string;
  status: MeetingStatus;
  source: MeetingSource;
  mediaType: MediaType;
  isDemo: boolean;
  prospectAccountId: string | null;
  prospectAccount: { id: string; name: string; domain: string | null } | null;
  botStatus: BotStatus | null;
  scheduledAt: Date;
  createdAt: Date;
  complianceScore: number | null;
  meetingType: string | null;
  actionItemsCount: number;
  owner: MeetingOwnerSummary;
  caseId: string | null;
  legalCase: {
    id: string;
    title: string;
    cnjNumber: string | null;
    isDemo: boolean;
    isSecretJustice: boolean;
  } | null;
}

export interface PaginatedMeetingsResponse {
  items: MeetingListItem[];
  nextCursor: string | null;
}

export interface ReprocessMeetingResponse {
  meetingId: string;
  status: MeetingStatus;
  mode: 'retriggered' | 'reupload';
  uploadUrl?: string;
  contentType?: string;
  expiresInSeconds?: number;
  requiredHeaders?: Record<string, string>;
}

function extractMeetingTypeFromNotes(
  notes: string | null | undefined,
): string | null {
  if (!notes) return null;
  const match = notes.match(
    /Categoria:\s*(DEMO|NEGOTIATION|FOLLOW_UP|CLOSING)/i,
  );
  return match ? match[1].toUpperCase() : null;
}

export interface MeetingPlaybookSummary {
  id: string;
  name: string;
  methodology: string;
}

export interface FollowUpEmailStored {
  tone: FollowUpTone;
  subject: string;
  body: string;
  generatedAt: string;
}

export interface FollowUpEmailResponse extends FollowUpEmailStored {
  cached: boolean;
}

export interface CitationReviewEntry {
  verified: boolean;
  reviewedByUserId: string;
  reviewedByName: string;
  reviewedAt: string;
}

export type CitationReviewsMap = Record<string, CitationReviewEntry>;

function parseCitationReviews(raw: unknown): CitationReviewsMap | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const out: CitationReviewsMap = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      !key.trim() ||
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value)
    ) {
      continue;
    }
    const obj = value as Record<string, unknown>;
    if (typeof obj.verified !== 'boolean') {
      continue;
    }
    out[key] = {
      verified: obj.verified,
      reviewedByUserId:
        typeof obj.reviewedByUserId === 'string' ? obj.reviewedByUserId : '',
      reviewedByName:
        typeof obj.reviewedByName === 'string' ? obj.reviewedByName : '',
      reviewedAt: typeof obj.reviewedAt === 'string' ? obj.reviewedAt : '',
    };
  }
  return Object.keys(out).length > 0 ? out : null;
}

export interface MeetingDetailResponse {
  id: string;
  organizationId: string;
  title: string;
  scheduledAt: Date;
  videoUrl: string | null;
  mediaUrl: string | null;
  mediaType: MediaType;
  mediaMimeType: string | null;
  audioUrl: string | null;
  mediaPurgedAt: Date | null;
  mediaPurgedReason: string | null;
  caseId: string | null;
  hearingLabel: string | null;
  legalCase: {
    id: string;
    title: string;
    cnjNumber: string | null;
    area: string;
    court: string;
    representingSide: string;
    isSecretJustice: boolean;
    mediaRetentionPolicy: MediaRetentionPolicy;
  } | null;
  caseSummary: {
    id: string;
    cnjNumber: string | null;
    title: string;
    area: string;
    court: string;
    representingSide: string;
    isSecretJustice: boolean;
  } | null;
  speakerLabels: SpeakerLabelsMap | null;
  speakerSamples: SpeakerSampleSummary[];
  transcriptEditsCount: number;
  humanReviewedSegmentsCount: number;
  citationReviews: CitationReviewsMap | null;
  status: MeetingStatus;
  source: MeetingSource;
  botStatus: BotStatus | null;
  externalMeetingUrl: string | null;
  userId: string;
  owner: MeetingOwnerSummary;
  playbook: MeetingPlaybookSummary | null;
  scorecardResults: ScorecardCriterionResultDto[] | null;
  followUpEmail: FollowUpEmailStored | null;
  transcriptSegments: ForensicTranscriptSegment[] | null;
  objections: ObjectionItemDto[] | null;
  talkMetrics: TalkMetricsDto | null;
  dealHealth: DealHealthDto | null;
  coachingRewrites: CoachingRewriteDto[] | null;
  handoffAudit: HandoffAuditDto | null;
  whatsappKit: WhatsappKitDto | null;
  aiTelemetry: AiTelemetryDto | null;
  recordingConsentConfirmed: boolean;
  recordingConsentConfirmedAt: Date | null;
  isDemo: boolean;
  analyzedAt: Date | null;
  prospectAccountId: string | null;
  prospectAccount: { id: string; name: string; domain: string | null } | null;
  createdAt: Date;
  updatedAt: Date;
  complianceScore: {
    id: string;
    score: number;
    notes: string | null;
    createdAt: Date;
    updatedAt: Date;
  } | null;
  actionItems: Array<{
    id: string;
    type: ActionItemType;
    description: string;
    timestampSeconds: number | null;
    createdAt: Date;
    updatedAt: Date;
  }>;
}

const DEFAULT_BEDROCK_MODEL_BASIC = 'amazon.nova-lite-v1:0';
const DEFAULT_BEDROCK_MODEL_ENTERPRISE =
  'us.anthropic.claude-sonnet-4-5-20250929-v1:0';

const TONE_INSTRUCTIONS: Record<FollowUpTone, string> = {
  CONSULTATIVE:
    'Tom consultivo, empático e parceiro: destaque entendimento das dores, valor gerado e próximos passos claros sem soar agressivo.',
  DIRECT:
    'Tom direto, objetivo e orientado a ação: parágrafos curtos, lista enxuta de próximos passos com prazos e chamada para confirmação.',
  EXECUTIVE:
    'Tom executivo e estratégico: foco em impacto de negócio, ROI, alinhamento com stakeholders e resumo conciso em bullet points.',
};

function parseScorecardResults(
  raw: Prisma.JsonValue | null | undefined,
): ScorecardCriterionResultDto[] | null {
  if (!Array.isArray(raw)) return null;
  return raw as unknown as ScorecardCriterionResultDto[];
}

function parseTranscriptSegments(
  raw: Prisma.JsonValue | null | undefined,
): TranscriptSegmentDto[] | null {
  if (!Array.isArray(raw)) return null;
  return raw as unknown as TranscriptSegmentDto[];
}

function parseObjections(
  raw: Prisma.JsonValue | null | undefined,
): ObjectionItemDto[] | null {
  if (!Array.isArray(raw)) return null;
  return raw as unknown as ObjectionItemDto[];
}

function parseTalkMetrics(
  raw: Prisma.JsonValue | null | undefined,
): TalkMetricsDto | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as unknown as TalkMetricsDto;
}

function parseDealHealth(
  raw: Prisma.JsonValue | null | undefined,
): DealHealthDto | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as unknown as DealHealthDto;
}

function parseCoachingRewrites(
  raw: Prisma.JsonValue | null | undefined,
): CoachingRewriteDto[] | null {
  if (!Array.isArray(raw)) return null;
  return raw as unknown as CoachingRewriteDto[];
}

function parseHandoffAudit(
  raw: Prisma.JsonValue | null | undefined,
): HandoffAuditDto | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as unknown as HandoffAuditDto;
}

function parseWhatsappKit(
  raw: Prisma.JsonValue | null | undefined,
): WhatsappKitDto | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as unknown as WhatsappKitDto;
}

function parseAiTelemetry(
  raw: Prisma.JsonValue | null | undefined,
): AiTelemetryDto | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as unknown as AiTelemetryDto;
}

function parseFollowUpEmail(
  raw: Prisma.JsonValue | null | undefined,
): FollowUpEmailStored | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.tone === 'string' &&
    typeof obj.subject === 'string' &&
    typeof obj.body === 'string' &&
    typeof obj.generatedAt === 'string'
  ) {
    return {
      tone: obj.tone as FollowUpTone,
      subject: obj.subject,
      body: obj.body,
      generatedAt: obj.generatedAt,
    };
  }
  return null;
}

@Injectable()
export class MeetingsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MeetingsService.name);
  private readonly s3: S3Client;
  private readonly sqs: SQSClient;
  private readonly sqsAudioQueueUrl: string;
  private readonly bedrock: BedrockRuntimeClient;
  private readonly bedrockModelBasic: string;
  private readonly bedrockModelEnterprise: string;
  private readonly bucket: string;
  private readonly readPresignedUrlTtlSeconds: number;
  private staleSweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly meetingsGateway: MeetingsGateway,
    config: ConfigService,
    @Optional() private readonly webhooksService?: WebhooksService,
    @Optional() bedrockClient?: BedrockRuntimeClient,
    @Optional() private readonly webhookOutboxWorker?: WebhookOutboxWorker,
    @Optional() private readonly quotaService?: QuotaService,
    @Optional() private readonly usageLedgerService?: UsageLedgerService,
    @Optional() private readonly actionsService?: ActionsService,
    @Optional() private readonly semanticMemory?: SemanticMemoryService,
    @Optional() private readonly caseAccess?: CaseAccessService,
    @Optional() private readonly mediaRetentionWorker?: MediaRetentionWorker,
  ) {
    this.bucket = config.getOrThrow<string>('S3_BUCKET_NAME');
    this.readPresignedUrlTtlSeconds = resolveReadPresignedUrlTtlSeconds(
      config.get<string>('S3_READ_URL_EXPIRES_SECONDS') ??
        process.env.S3_READ_URL_EXPIRES_SECONDS,
    );
    const awsRegion = config.getOrThrow<string>('AWS_REGION');
    const bedrockRegion = config.get<string>('BEDROCK_REGION') || awsRegion;
    this.bedrockModelBasic =
      config.get<string>('BEDROCK_MODEL_BASIC') || DEFAULT_BEDROCK_MODEL_BASIC;
    this.bedrockModelEnterprise =
      config.get<string>('BEDROCK_MODEL_ENTERPRISE') ||
      DEFAULT_BEDROCK_MODEL_ENTERPRISE;
    const accessKeyId = config.get<string>('AWS_ACCESS_KEY_ID');
    const secretAccessKey = config.get<string>('AWS_SECRET_ACCESS_KEY');
    const sessionToken = config.get<string>('AWS_SESSION_TOKEN');

    const credentialsConfig =
      accessKeyId && secretAccessKey
        ? {
            credentials: {
              accessKeyId,
              secretAccessKey,
              ...(sessionToken ? { sessionToken } : {}),
            },
          }
        : {};

    // Usa credenciais do .env quando definidas localmente; em produção (EC2/ECS) usa IAM Role.
    // requestChecksumCalculation: 'WHEN_REQUIRED' evita x-amz-checksum-crc32=AAAAAA== em Presigned URLs.
    this.s3 = new S3Client({
      region: awsRegion,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      ...credentialsConfig,
    });

    this.sqs = new SQSClient({
      region: awsRegion,
      ...credentialsConfig,
    });
    this.sqsAudioQueueUrl = (
      config.get<string>('SQS_AUDIO_QUEUE_URL') ??
      process.env.SQS_AUDIO_QUEUE_URL ??
      ''
    ).trim();

    this.bedrock =
      bedrockClient ??
      new BedrockRuntimeClient({
        region: bedrockRegion,
        ...credentialsConfig,
      });
  }

  onModuleInit(): void {
    this.staleSweepTimer = setInterval(() => {
      void this.markStalePendingMeetings().catch((err) => {
        this.logger.warn(
          `Falha no sweep periódico de reuniões PENDING travadas: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }, STALE_SWEEP_INTERVAL_MS);
    this.staleSweepTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.staleSweepTimer) {
      clearInterval(this.staleSweepTimer);
      this.staleSweepTimer = null;
    }
  }

  async markStalePendingMeetings(organizationId?: string): Promise<number> {
    const cutoff = new Date(Date.now() - STALE_PENDING_THRESHOLD_MS);
    const result = await this.prisma.meeting.updateMany({
      where: {
        ...(organizationId ? { organizationId } : {}),
        status: MeetingStatus.PENDING,
        createdAt: { lt: cutoff },
      },
      data: {
        status: MeetingStatus.FAILED,
      },
    });
    if (result.count > 0) {
      this.logger.warn(
        `[Stale Pending Sweep] ${result.count} reunião(ões) PENDING há >30 min marcada(s) como FAILED.`,
      );
    }
    return result.count;
  }

  async findAllForActor(
    actor: AuthenticatedUser,
    options?: { limit?: number; cursor?: string; filterUserId?: string },
  ): Promise<PaginatedMeetingsResponse> {
    await this.markStalePendingMeetings(actor.organizationId);

    const safeLimit = Math.min(
      MAX_PAGE_LIMIT,
      Math.max(1, options?.limit ?? DEFAULT_PAGE_LIMIT),
    );

    let scopedUserId: string | undefined;
    if (actor.role === UserRole.MANAGER) {
      if (options?.filterUserId) {
        const targetMember = await this.prisma.user.findFirst({
          where: {
            id: options.filterUserId,
            organizationId: actor.organizationId,
          },
          select: { id: true },
        });
        if (!targetMember) {
          throw new BadRequestException(
            'Vendedor informado não pertence a esta organização.',
          );
        }
        scopedUserId = targetMember.id;
      }
    } else {
      // SELLER só enxerga as próprias reuniões (mesmo que tente passar ?userId)
      if (options?.filterUserId && options.filterUserId !== actor.id) {
        throw new ForbiddenException(
          'Vendedores podem listar apenas as próprias reuniões.',
        );
      }
      scopedUserId = actor.id;
    }

    const rows = await this.prisma.meeting.findMany({
      where: {
        organizationId: actor.organizationId,
        ...(scopedUserId ? { userId: scopedUserId } : {}),
        // ACL Estrita Art. 189 CPC: gravações de processos sob Segredo de Justiça
        // só são retornadas se actor.id for CaseMember (mesmo para MANAGER).
        OR: [
          { caseId: null },
          { legalCase: { isSecretJustice: false } },
          {
            legalCase: {
              members: { some: { userId: actor.id } },
            },
          },
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: safeLimit + 1,
      ...(options?.cursor
        ? {
            cursor: { id: options.cursor },
            skip: 1,
          }
        : {}),
      select: {
        id: true,
        title: true,
        status: true,
        source: true,
        mediaType: true,
        isDemo: true,
        caseId: true,
        legalCase: {
          select: {
            id: true,
            title: true,
            cnjNumber: true,
            isDemo: true,
            isSecretJustice: true,
          },
        },
        prospectAccountId: true,
        prospectAccount: {
          select: { id: true, name: true, domain: true },
        },
        botStatus: true,
        scheduledAt: true,
        createdAt: true,
        user: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        complianceScore: {
          select: {
            score: true,
            notes: true,
          },
        },
        _count: {
          select: {
            actionItems: true,
          },
        },
      },
    });

    const hasMore = rows.length > safeLimit;
    const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
    const items: MeetingListItem[] = pageRows.map((row) => ({
      id: row.id,
      title: row.title,
      status: row.status,
      source: row.source ?? MeetingSource.MANUAL_UPLOAD,
      mediaType: row.mediaType ?? MediaType.VIDEO,
      isDemo: Boolean(row.isDemo),
      prospectAccountId: row.prospectAccountId ?? null,
      prospectAccount: row.prospectAccount ?? null,
      botStatus: row.botStatus ?? null,
      scheduledAt: row.scheduledAt ?? row.createdAt,
      createdAt: row.createdAt,
      complianceScore:
        row.complianceScore !== null ? Number(row.complianceScore.score) : null,
      meetingType: extractMeetingTypeFromNotes(row.complianceScore?.notes),
      actionItemsCount: row._count.actionItems,
      owner: row.user,
      caseId: row.caseId ?? null,
      legalCase: row.legalCase ?? null,
    }));

    return {
      items,
      nextCursor: hasMore ? items[items.length - 1].id : null,
    };
  }

  async removeById(
    id: string,
    actor: AuthenticatedUser,
    req?: Request,
  ): Promise<{ deleted: true; s3ObjectsDeleted: number }> {
    const meeting = await this.prisma.meeting.findFirst({
      where: { id, organizationId: actor.organizationId },
      select: { id: true, userId: true, caseId: true, hearingLabel: true },
    });

    if (!meeting) {
      throw new NotFoundException(`Meeting ${id} not found`);
    }

    if (meeting.caseId && this.caseAccess) {
      await this.caseAccess.assertCanWriteCase(actor, meeting.caseId);
    } else if (actor.role !== UserRole.MANAGER && meeting.userId !== actor.id) {
      throw new ForbiddenException(
        'Você só tem permissão para excluir as próprias reuniões.',
      );
    }

    if (meeting.caseId && this.caseAccess) {
      await this.caseAccess
        .recordAudit({
          organizationId: actor.organizationId,
          caseId: meeting.caseId,
          userId: actor.id,
          action: CaseAuditAction.DELETE_HEARING,
          resourceType: 'HEARING',
          resourceId: meeting.id,
          req,
          metadata: { hearingLabel: meeting.hearingLabel ?? null },
        })
        .catch(() => undefined);
    }

    // Exclusão real em cascata no S3 (conformidade LGPD): apaga original.mp4, audio.mp3 e demais artefatos do prefixo
    const prefix = `meetings/${meeting.userId}/${meeting.id}/`;
    let s3ObjectsDeleted = 0;
    try {
      const listed = await this.s3.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
        }),
      );
      const keys = (listed.Contents ?? [])
        .map((obj) => obj.Key)
        .filter((k): k is string => typeof k === 'string' && k.length > 0);
      if (keys.length > 0) {
        await this.s3.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: {
              Objects: keys.map((Key) => ({ Key })),
              Quiet: true,
            },
          }),
        );
        s3ObjectsDeleted = keys.length;
      }
    } catch (error) {
      this.logger.warn(
        `[LGPD Delete S3] Não foi possível limpar objetos S3 em ${prefix}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    await this.prisma.meeting.delete({
      where: { id: meeting.id },
    });

    return { deleted: true, s3ObjectsDeleted };
  }

  async reprocessById(
    id: string,
    actor: AuthenticatedUser,
  ): Promise<ReprocessMeetingResponse> {
    const meeting = await this.prisma.meeting.findFirst({
      where: { id, organizationId: actor.organizationId },
      select: {
        id: true,
        userId: true,
        caseId: true,
        status: true,
        videoUrl: true,
        playbookId: true,
        createdAt: true,
        organization: {
          select: { plan: true },
        },
      },
    });

    if (!meeting) {
      throw new NotFoundException(`Meeting ${id} not found`);
    }

    if (meeting.caseId && this.caseAccess) {
      await this.caseAccess.assertCanWriteCase(actor, meeting.caseId);
    } else if (actor.role !== UserRole.MANAGER && meeting.userId !== actor.id) {
      throw new ForbiddenException(
        'Você só tem permissão para reprocessar as próprias reuniões.',
      );
    }

    const isStalePending =
      meeting.status === MeetingStatus.PENDING &&
      Date.now() - meeting.createdAt.getTime() >= STALE_PENDING_THRESHOLD_MS;

    if (meeting.status !== MeetingStatus.FAILED && !isStalePending) {
      throw new BadRequestException(
        'Apenas reuniões com falha ou em processamento há mais de 30 minutos podem ser reprocessadas.',
      );
    }

    const plan = meeting.organization.plan;
    const s3Metadata: Record<string, string> = {
      plan: toAwsPlanMeta(plan),
      ...(meeting.playbookId ? { 'playbook-id': meeting.playbookId } : {}),
    };
    // Preserva rigorosamente o prefixo S3 meetings/{ownerUserId}/{meetingId}/original.mp4
    const key = `meetings/${meeting.userId}/${meeting.id}/original.mp4`;

    // Tenta re-disparar o pipeline S3 -> SQS copiando o vídeo existente sobre si mesmo.
    try {
      await this.s3.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      );

      await this.s3.send(
        new CopyObjectCommand({
          Bucket: this.bucket,
          CopySource: `${this.bucket}/${key}`,
          Key: key,
          ContentType: ALLOWED_CONTENT_TYPE,
          Metadata: s3Metadata,
          MetadataDirective: 'REPLACE',
        }),
      );

      await this.prisma.meeting.update({
        where: { id: meeting.id },
        data: {
          status: MeetingStatus.PENDING,
          createdAt: new Date(),
        },
      });

      return {
        meetingId: meeting.id,
        status: MeetingStatus.PENDING,
        mode: 'retriggered',
      };
    } catch {
      // Se o vídeo não existe no S3 (upload interrompido), gera nova Presigned URL para reenvio limpo.
      const command = new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: ALLOWED_CONTENT_TYPE,
        Metadata: s3Metadata,
      });

      const uploadUrl = await getSignedUrl(this.s3, command, {
        expiresIn: PRESIGNED_URL_TTL_SECONDS,
        unsignableHeaders: new Set(['x-amz-meta-plan']),
        ...(meeting.playbookId
          ? { unhoistableHeaders: new Set(['x-amz-meta-playbook-id']) }
          : {}),
      });

      await this.prisma.meeting.update({
        where: { id: meeting.id },
        data: {
          status: MeetingStatus.PENDING,
          createdAt: new Date(),
        },
      });

      return {
        meetingId: meeting.id,
        status: MeetingStatus.PENDING,
        mode: 'reupload',
        uploadUrl,
        contentType: ALLOWED_CONTENT_TYPE,
        expiresInSeconds: PRESIGNED_URL_TTL_SECONDS,
        requiredHeaders: {
          'Content-Type': ALLOWED_CONTENT_TYPE,
          ...(meeting.playbookId
            ? { 'x-amz-meta-playbook-id': meeting.playbookId }
            : {}),
        },
      };
    }
  }

  async findOneById(
    id: string,
    actor: AuthenticatedUser,
    req?: Request,
  ): Promise<MeetingDetailResponse> {
    const meeting = await this.prisma.meeting.findFirst({
      where: { id, organizationId: actor.organizationId },
      include: {
        user: {
          select: { id: true, name: true, email: true },
        },
        playbook: {
          select: { id: true, name: true, methodology: true },
        },
        prospectAccount: {
          select: { id: true, name: true, domain: true },
        },
        legalCase: {
          select: {
            id: true,
            title: true,
            cnjNumber: true,
            area: true,
            court: true,
            representingSide: true,
            isSecretJustice: true,
            mediaRetentionPolicy: true,
          },
        },
        complianceScore: true,
        actionItems: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!meeting) {
      throw new NotFoundException(`Meeting ${id} not found`);
    }

    // Se a mídia pertence a um processo, aplica ACL de Segredo de Justiça
    if (meeting.caseId && this.caseAccess) {
      await this.caseAccess.assertCanReadCase(actor, meeting.caseId);
    } else if (actor.role !== UserRole.MANAGER && meeting.userId !== actor.id) {
      throw new ForbiddenException(
        'Você só tem permissão para visualizar as próprias reuniões.',
      );
    }

    let signedMediaUrl: string | null = null;
    if (!meeting.mediaPurgedAt) {
      const mediaSourceUri =
        meeting.mediaType === MediaType.AUDIO
          ? meeting.mediaS3Key
            ? `s3://${this.bucket}/${meeting.mediaS3Key}`
            : meeting.audioUrl ||
              `s3://${this.bucket}/meetings/${meeting.userId}/${meeting.id}/audio.mp3`
          : meeting.videoUrl;
      signedMediaUrl = await this.generateReadPresignedUrl(mediaSourceUri);

      if (meeting.caseId && this.caseAccess) {
        await this.caseAccess
          .recordAudit({
            organizationId: actor.organizationId,
            caseId: meeting.caseId,
            userId: actor.id,
            action: CaseAuditAction.PLAY_MEDIA,
            resourceType: 'HEARING',
            resourceId: meeting.id,
            req,
          })
          .catch(() => undefined);
      }
    }

    const normalizedSegments = normalizeTranscriptSegments(
      meeting.transcriptSegments,
    );
    const parsedSpeakerLabels = parseSpeakerLabels(meeting.speakerLabels);
    const speakerSamples = extractSpeakerSamples(
      normalizedSegments,
      parsedSpeakerLabels,
    );
    const parsedCitationReviews = parseCitationReviews(meeting.citationReviews);

    return {
      id: meeting.id,
      organizationId: meeting.organizationId,
      title: meeting.title,
      scheduledAt: meeting.scheduledAt,
      videoUrl: signedMediaUrl,
      mediaUrl: signedMediaUrl,
      mediaType: meeting.mediaType ?? MediaType.VIDEO,
      mediaMimeType: meeting.mediaMimeType ?? null,
      audioUrl: meeting.audioUrl,
      mediaPurgedAt: meeting.mediaPurgedAt ?? null,
      mediaPurgedReason: meeting.mediaPurgedReason ?? null,
      caseId: meeting.caseId ?? null,
      hearingLabel: meeting.hearingLabel ?? null,
      legalCase: meeting.legalCase ?? null,
      caseSummary: meeting.legalCase
        ? {
            id: meeting.legalCase.id,
            cnjNumber: meeting.legalCase.cnjNumber,
            title: meeting.legalCase.title,
            area: meeting.legalCase.area,
            court: meeting.legalCase.court,
            representingSide: meeting.legalCase.representingSide,
            isSecretJustice: meeting.legalCase.isSecretJustice,
          }
        : null,
      speakerLabels: parsedSpeakerLabels,
      speakerSamples,
      transcriptEditsCount: meeting.transcriptEditsCount ?? 0,
      humanReviewedSegmentsCount: meeting.humanReviewedSegmentsCount ?? 0,
      citationReviews: parsedCitationReviews,
      status: meeting.status,
      source: meeting.source ?? MeetingSource.MANUAL_UPLOAD,
      botStatus: meeting.botStatus ?? null,
      externalMeetingUrl: meeting.externalMeetingUrl ?? null,
      userId: meeting.userId,
      owner: meeting.user,
      playbook: meeting.playbook
        ? {
            id: meeting.playbook.id,
            name: meeting.playbook.name,
            methodology: meeting.playbook.methodology,
          }
        : null,
      scorecardResults: parseScorecardResults(meeting.scorecardResults),
      followUpEmail: parseFollowUpEmail(meeting.followUpEmail),
      transcriptSegments: normalizedSegments,
      objections: parseObjections(meeting.objections),
      talkMetrics: parseTalkMetrics(meeting.talkMetrics),
      dealHealth: parseDealHealth(meeting.dealHealth),
      coachingRewrites: parseCoachingRewrites(meeting.coachingRewrites),
      handoffAudit: parseHandoffAudit(meeting.handoffAudit),
      whatsappKit: parseWhatsappKit(meeting.whatsappKit),
      aiTelemetry: parseAiTelemetry(meeting.aiTelemetry),
      recordingConsentConfirmed: Boolean(meeting.recordingConsentConfirmed),
      recordingConsentConfirmedAt: meeting.recordingConsentConfirmedAt ?? null,
      isDemo: Boolean(meeting.isDemo),
      analyzedAt: meeting.analyzedAt ?? null,
      prospectAccountId: meeting.prospectAccountId ?? null,
      prospectAccount: meeting.prospectAccount ?? null,
      createdAt: meeting.createdAt,
      updatedAt: meeting.updatedAt,
      complianceScore: meeting.complianceScore
        ? {
          id: meeting.complianceScore.id,
          score: Number(meeting.complianceScore.score),
          notes: meeting.complianceScore.notes,
          createdAt: meeting.complianceScore.createdAt,
          updatedAt: meeting.complianceScore.updatedAt,
        }
        : null,
      actionItems: meeting.actionItems.map((item) => ({
        id: item.id,
        type: item.type,
        description: item.description,
        timestampSeconds: item.timestampSeconds ?? null,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      })),
    };
  }

  async getFreshMediaUrl(
    id: string,
    actor: AuthenticatedUser,
    req?: Request,
  ): Promise<{
    meetingId: string;
    mediaUrl: string;
    mediaType: MediaType;
    mediaMimeType: string | null;
    expiresInSeconds: number;
  }> {
    const meeting = await this.prisma.meeting.findFirst({
      where: { id, organizationId: actor.organizationId },
      select: {
        id: true,
        organizationId: true,
        userId: true,
        caseId: true,
        mediaType: true,
        mediaMimeType: true,
        mediaS3Key: true,
        audioUrl: true,
        videoUrl: true,
        mediaPurgedAt: true,
      },
    });

    if (!meeting) {
      throw new NotFoundException(`Meeting ${id} not found`);
    }

    if (meeting.caseId && this.caseAccess) {
      await this.caseAccess.assertCanReadCase(actor, meeting.caseId);
    } else if (actor.role !== UserRole.MANAGER && meeting.userId !== actor.id) {
      throw new ForbiddenException(
        'Você só tem permissão para visualizar as próprias audiências.',
      );
    }

    if (meeting.mediaPurgedAt) {
      throw new GoneException(
        'A mídia desta audiência foi expurgada conforme a política de retenção do processo.',
      );
    }

    const mediaSourceUri =
      meeting.mediaType === MediaType.AUDIO
        ? meeting.mediaS3Key
          ? `s3://${this.bucket}/${meeting.mediaS3Key}`
          : meeting.audioUrl ||
            `s3://${this.bucket}/meetings/${meeting.userId}/${meeting.id}/audio.mp3`
        : meeting.videoUrl;

    const mediaUrl = await this.generateReadPresignedUrl(mediaSourceUri);

    if (meeting.caseId && this.caseAccess) {
      await this.caseAccess
        .recordAudit({
          organizationId: actor.organizationId,
          caseId: meeting.caseId,
          userId: actor.id,
          action: CaseAuditAction.PLAY_MEDIA,
          resourceType: 'HEARING',
          resourceId: meeting.id,
          req,
          metadata: { refreshedUrl: true },
        })
        .catch(() => undefined);
    }

    return {
      meetingId: meeting.id,
      mediaUrl,
      mediaType: meeting.mediaType ?? MediaType.VIDEO,
      mediaMimeType: meeting.mediaMimeType ?? null,
      expiresInSeconds: this.readPresignedUrlTtlSeconds,
    };
  }

  private async generateReadPresignedUrl(storedUrl: string): Promise<string> {
    const { bucket, key } = this.extractS3Location(storedUrl);

    try {
      return await getSignedUrl(
        this.s3,
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
        }),
        { expiresIn: this.readPresignedUrlTtlSeconds },
      );
    } catch (error) {
      this.logger.error(
        `Failed to generate read presigned URL for s3://${bucket}/${key}: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
      throw new InternalServerErrorException(
        'Could not generate video playback URL',
      );
    }
  }

  private extractS3Location(storedUrl: string): {
    bucket: string;
    key: string;
  } {
    if (storedUrl.startsWith('s3://')) {
      const withoutScheme = storedUrl.slice('s3://'.length);
      const slashIndex = withoutScheme.indexOf('/');
      if (slashIndex > 0) {
        return {
          bucket: withoutScheme.slice(0, slashIndex),
          key: withoutScheme.slice(slashIndex + 1),
        };
      }
    }

    // Fallback caso tenha sido salva uma URL HTTPS do S3 no banco
    try {
      const parsed = new URL(storedUrl);
      const key = parsed.pathname.replace(/^\/+/, '');
      const hostParts = parsed.hostname.split('.');
      const bucket =
        hostParts.length >= 4 && hostParts[1] === 's3'
          ? hostParts[0]
          : this.bucket;
      return { bucket, key };
    } catch {
      return { bucket: this.bucket, key: storedUrl.replace(/^\/+/, '') };
    }
  }

  async createUploadUrl(
    actor: AuthenticatedUser,
    dto: CreateUploadUrlDto,
    req?: Request,
  ): Promise<UploadUrlResponse> {
    // Defesa em profundidade: revalida mesmo com o ValidationPipe.
    if (!Number.isInteger(dto.fileSize) || dto.fileSize <= 0) {
      throw new BadRequestException('fileSize must be a positive integer');
    }

    const audioSources = new Set<MeetingSource>([
      MeetingSource.AUDIO_UPLOAD,
      MeetingSource.WHATSAPP_AUDIO,
      MeetingSource.PHONE_CALL_AUDIO,
    ]);
    const normalizedMime = (dto.contentType ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    const isAudioRequest =
      dto.mediaType === MediaType.AUDIO ||
      (dto.source !== undefined && audioSources.has(dto.source)) ||
      normalizedMime.startsWith('audio/');

    let resolvedMediaType: MediaType = MediaType.VIDEO;
    let resolvedContentType = ALLOWED_CONTENT_TYPE;
    let resolvedExt = 'mp4';
    let resolvedSource: MeetingSource = dto.source ?? MeetingSource.MANUAL_UPLOAD;

    if (isAudioRequest) {
      resolvedMediaType = MediaType.AUDIO;
      const mimeToUse = normalizedMime || 'audio/mpeg';
      const ext = ALLOWED_AUDIO_MIME_TO_EXT[mimeToUse];
      if (!ext) {
        throw new BadRequestException(
          `Formato de áudio não suportado (${mimeToUse}). Use MP3, M4A, OGG, OPUS, WAV ou WEBM.`,
        );
      }
      if (dto.fileSize > MAX_AUDIO_FILE_SIZE_BYTES) {
        throw new BadRequestException(
          'Arquivo de áudio excede o limite de 200 MB.',
        );
      }
      if (dto.recordingConsentConfirmed !== true) {
        throw new BadRequestException(
          'Para captura de áudio sem bot, é obrigatório confirmar o aviso verbal de gravação aos participantes (LGPD).',
        );
      }
      resolvedContentType = mimeToUse;
      resolvedExt = ext;
      if (!audioSources.has(resolvedSource)) {
        resolvedSource = MeetingSource.AUDIO_UPLOAD;
      }
    } else {
      if (dto.fileSize > MAX_FILE_SIZE_BYTES) {
        throw new HttpException(
          'File exceeds the 2GB limit',
          HttpStatus.PAYLOAD_TOO_LARGE,
        );
      }
      if (normalizedMime) {
        const ext = ALLOWED_VIDEO_MIME_TO_EXT[normalizedMime];
        if (!ext) {
          throw new BadRequestException(
            `Formato de vídeo não suportado (${normalizedMime}). Use MP4 ou WEBM.`,
          );
        }
        resolvedContentType = normalizedMime;
        resolvedExt = ext;
      }
      if (dto.recordingConsentConfirmed === false) {
        throw new BadRequestException(
          'É obrigatório confirmar que os participantes foram avisados sobre a gravação desta reunião (LGPD).',
        );
      }
    }

    await this.quotaService?.assertCanUploadMeeting(actor.organizationId);

    if (dto.caseId && this.caseAccess) {
      await this.caseAccess.assertCanReadCase(actor, dto.caseId);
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

    let resolvedPlaybookId: string | null = null;
    if (dto.playbookId) {
      const playbook = await this.prisma.playbook.findFirst({
        where: {
          id: dto.playbookId,
          organizationId: user.organizationId,
          isActive: true,
        },
        select: { id: true },
      });
      if (!playbook) {
        throw new NotFoundException(
          'Playbook não encontrado nesta organização.',
        );
      }
      resolvedPlaybookId = playbook.id;
    }

    const resolvedPlan = user.organization?.plan ?? user.plan;
    const meetingId = randomUUID();
    // Áudio-First usa audio.{ext} (bypass completo da Lambda 1 / FFmpeg);
    // Vídeo preserva o prefixo meetings/{userId}/{meetingId}/original.mp4.
    const key =
      resolvedMediaType === MediaType.AUDIO
        ? `meetings/${user.id}/${meetingId}/audio.${resolvedExt}`
        : `meetings/${user.id}/${meetingId}/original.mp4`;

    const requiredHeaders: Record<string, string> = {
      'Content-Type': resolvedContentType,
      ...(resolvedPlaybookId
        ? { 'x-amz-meta-playbook-id': resolvedPlaybookId }
        : {}),
    };

    const s3Metadata: Record<string, string> = {
      plan: toAwsPlanMeta(resolvedPlan),
      ...(resolvedPlaybookId ? { 'playbook-id': resolvedPlaybookId } : {}),
    };

    let uploadUrl: string;
    try {
      uploadUrl = await getSignedUrl(
        this.s3,
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          ContentType: resolvedContentType,
          ContentLength: dto.fileSize,
          Metadata: s3Metadata,
        }),
        {
          expiresIn: PRESIGNED_URL_TTL_SECONDS,
          ...(resolvedPlaybookId
            ? { unhoistableHeaders: new Set(['x-amz-meta-playbook-id']) }
            : {}),
        },
      );
    } catch (error) {
      this.logger.error('Failed to generate presigned URL', error);
      throw new InternalServerErrorException('Could not generate upload URL');
    }

    try {
      const now = new Date();
      // userId e organizationId vêm SEMPRE do JWT/banco; nunca do corpo da requisição.
      await this.prisma.meeting.create({
        data: {
          id: meetingId,
          organizationId: user.organizationId,
          title: dto.title.trim(),
          scheduledAt: now,
          videoUrl: `s3://${this.bucket}/${key}`,
          ...(resolvedMediaType === MediaType.AUDIO
            ? { audioUrl: `s3://${this.bucket}/${key}` }
            : {}),
          mediaType: resolvedMediaType,
          mediaMimeType: resolvedContentType,
          mediaS3Key: key,
          source: resolvedSource,
          status: MeetingStatus.PENDING,
          userId: user.id,
          ...(dto.recordingConsentConfirmed
            ? {
                recordingConsentConfirmed: true,
                recordingConsentConfirmedAt: now,
                consentDisclosureMode: 'VERBAL_DISCLOSURE_CONFIRMED',
              }
            : {}),
          ...(resolvedPlaybookId ? { playbookId: resolvedPlaybookId } : {}),
          ...(dto.caseId ? { caseId: dto.caseId } : {}),
          ...(dto.hearingLabel?.trim()
            ? { hearingLabel: dto.hearingLabel.trim() }
            : {}),
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2003'
      ) {
        throw new UnauthorizedException('User no longer exists');
      }
      this.logger.error('Failed to create meeting', error);
      throw new InternalServerErrorException('Could not create meeting');
    }

    if (dto.caseId && this.caseAccess) {
      await this.caseAccess
        .recordAudit({
          organizationId: actor.organizationId,
          caseId: dto.caseId,
          userId: actor.id,
          action: CaseAuditAction.UPLOAD_HEARING,
          resourceType: 'HEARING',
          resourceId: meetingId,
          req,
          metadata: {
            mediaType: resolvedMediaType,
            hearingLabel: dto.hearingLabel?.trim() || null,
          },
        })
        .catch(() => undefined);
    }

    return {
      meetingId,
      uploadUrl,
      contentType: resolvedContentType,
      expiresInSeconds: PRESIGNED_URL_TTL_SECONDS,
      requiredHeaders,
      mediaType: resolvedMediaType,
      mediaS3Key: key,
      requiresConfirmDispatch: resolvedMediaType === MediaType.AUDIO,
    };
  }

  /**
   * Confirma o upload direto de áudio no S3 e envia a mensagem diretamente para
   * a fila SQS da Lambda 2 (AnalyzeMeetingAudio), fazendo bypass completo da Lambda 1 (FFmpeg).
   */
  async confirmAudioUpload(
    id: string,
    actor: AuthenticatedUser,
  ): Promise<ConfirmAudioUploadResponse> {
    const meeting = await this.prisma.meeting.findFirst({
      where: { id, organizationId: actor.organizationId },
      select: {
        id: true,
        userId: true,
        caseId: true,
        organizationId: true,
        status: true,
        mediaType: true,
        mediaMimeType: true,
        mediaS3Key: true,
        playbookId: true,
        organization: { select: { plan: true } },
      },
    });

    if (!meeting) {
      throw new NotFoundException(`Meeting ${id} not found`);
    }

    if (meeting.caseId && this.caseAccess) {
      await this.caseAccess.assertCanWriteCase(actor, meeting.caseId);
    } else if (actor.role !== UserRole.MANAGER && meeting.userId !== actor.id) {
      throw new ForbiddenException(
        'Você só tem permissão para confirmar uploads das próprias reuniões.',
      );
    }

    if (meeting.mediaType !== MediaType.AUDIO) {
      throw new BadRequestException(
        'Este endpoint aplica-se somente a reuniões enviadas no modo Áudio-First.',
      );
    }

    // Idempotência: se já foi despachada ou concluída, retorna 200 sem duplicar na SQS
    if (
      meeting.status === MeetingStatus.ANALYZING ||
      meeting.status === MeetingStatus.COMPLETED
    ) {
      return {
        meetingId: meeting.id,
        dispatched: true,
        alreadyDispatched: true,
      };
    }

    const s3Key =
      meeting.mediaS3Key || `meetings/${meeting.userId}/${meeting.id}/audio.mp3`;

    let contentLength = 0;
    try {
      const head = await this.s3.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: s3Key,
        }),
      );
      contentLength = Number(head.ContentLength ?? 0);
    } catch {
      throw new BadRequestException(
        'Arquivo de áudio não encontrado no S3. Conclua o upload antes de confirmar o processamento.',
      );
    }

    if (contentLength <= 0 || contentLength > MAX_AUDIO_FILE_SIZE_BYTES) {
      throw new BadRequestException(
        'Arquivo de áudio inválido ou acima do limite de 200 MB.',
      );
    }

    if (!this.sqsAudioQueueUrl) {
      this.logger.warn(
        `[Audio-First] SQS_AUDIO_QUEUE_URL não configurada; upload confirmado no S3 sem disparo SQS (meetingId=${meeting.id}).`,
      );
      return {
        meetingId: meeting.id,
        dispatched: false,
        reason: 'SQS_NOT_CONFIGURED',
      };
    }

    const sqsBody = {
      Records: [
        {
          eventSource: 'aws:s3',
          s3: {
            bucket: { name: this.bucket },
            object: { key: s3Key, size: contentLength },
          },
        },
      ],
      meetingId: meeting.id,
      userId: meeting.userId,
      bucket: this.bucket,
      key: s3Key,
      plan: toAwsPlanMeta(meeting.organization?.plan),
      ...(meeting.playbookId ? { playbookId: meeting.playbookId } : {}),
      ...(meeting.mediaMimeType ? { contentType: meeting.mediaMimeType } : {}),
    };

    const sqsRes = await this.sqs.send(
      new SendMessageCommand({
        QueueUrl: this.sqsAudioQueueUrl,
        MessageBody: JSON.stringify(sqsBody),
      }),
    );

    await this.prisma.meeting.update({
      where: { id: meeting.id },
      data: { status: MeetingStatus.ANALYZING },
    });

    return {
      meetingId: meeting.id,
      dispatched: true,
      messageId: sqsRes.MessageId,
    };
  }

  async processAwsWebhook(dto: AwsWebhookDto): Promise<{ meetingId: string }> {
    const isLegalV3 =
      dto.promptVersion === 'OITIVA_LEGAL_V3' ||
      Boolean(dto.hearingSummary) ||
      Boolean(dto.summary);
    const resolvedScore =
      dto.complianceScore ?? dto.score ?? (isLegalV3 ? 100 : undefined);
    if (resolvedScore === undefined) {
      throw new BadRequestException(
        'Either complianceScore, score, or hearingSummary must be provided',
      );
    }

    const effectiveTelemetry = dto.aiTelemetry ?? dto.usageMetrics;
    if (
      effectiveTelemetry &&
      dto.durationSeconds !== undefined &&
      effectiveTelemetry.deepgramSeconds === undefined
    ) {
      effectiveTelemetry.deepgramSeconds = Math.round(dto.durationSeconds);
    }

    this.logger.log(
      `[AWS Webhook Recebido] meetingId=${dto.meetingId} | status=${dto.status ?? 'COMPLETED'} | promptVersion=${dto.promptVersion ?? 'LEGACY'} | segments=${dto.transcriptSegments?.length ?? 0} | keyFacts=${dto.keyFacts?.length ?? 0} | incidents=${dto.proceduralIncidents?.length ?? 0}`,
    );

    const legalSummary = dto.hearingSummary ?? dto.summary;
    const legalNotesFallback = legalSummary
      ? dto.legalTopics && dto.legalTopics.length > 0
        ? `Resumo: ${legalSummary}\n\nPalavras-chave: ${dto.legalTopics.join(', ')}`
        : `Resumo: ${legalSummary}`
      : null;

    const resolvedNotes =
      dto.notes ??
      dto.complianceNotes ??
      legalNotesFallback ??
      (dto.type ? `Categoria: ${dto.type}` : null);

    const normalizedActionItems = (dto.actionItems ?? [])
      .map((item) => {
        if (typeof item === 'string') {
          return {
            meetingId: dto.meetingId,
            type: ActionItemType.TASK,
            description: item.trim(),
            timestampSeconds: null as number | null,
          };
        }
        const ts =
          typeof item.timestampSeconds === 'number' &&
          Number.isFinite(item.timestampSeconds) &&
          item.timestampSeconds >= 0
            ? Math.round(item.timestampSeconds)
            : null;
        return {
          meetingId: dto.meetingId,
          type: item.type ?? ActionItemType.TASK,
          description: String(item.description ?? '').trim(),
          timestampSeconds: ts,
        };
      })
      .filter((item) => item.description.length > 0);

    const targetStatus = dto.status ?? MeetingStatus.COMPLETED;

    try {
      const serializedActionItems = normalizedActionItems.map(
        ({ type, description, timestampSeconds }) => ({
          type,
          description,
          ...(timestampSeconds !== null ? { timestampSeconds } : {}),
        }),
      );

      const {
        ownerUserId,
        organizationId,
        meetingCaseId,
        alreadyUpToDate,
        enqueuedWebhooks,
        newlyBilledMinutes,
      } = await this.prisma.$transaction(async (tx) => {
          const existing = await tx.meeting.findUnique({
            where: { id: dto.meetingId },
            select: {
              id: true,
              organizationId: true,
              caseId: true,
              title: true,
              userId: true,
              status: true,
              audioUrl: true,
              scorecardResults: true,
              transcriptSegments: true,
              objections: true,
              talkMetrics: true,
              dealHealth: true,
              coachingRewrites: true,
              handoffAudit: true,
              whatsappKit: true,
              billedMinutes: true,
              complianceScore: {
                select: { score: true, notes: true },
              },
              actionItems: {
                select: {
                  type: true,
                  description: true,
                  timestampSeconds: true,
                },
                orderBy: { createdAt: 'asc' },
              },
            },
          });

          // Sem fallback: o webhook nunca cria reuniões nem atribui dono arbitrário.
          if (!existing) {
            throw new NotFoundException(`Meeting ${dto.meetingId} not found`);
          }

          // Garante que o audioUrl pertence ao prefixo do dono e da reunião.
          if (
            dto.audioUrl &&
            !dto.audioUrl.includes(
              `meetings/${existing.userId}/${existing.id}/`,
            )
          ) {
            throw new BadRequestException(
              'audioUrl does not belong to this meeting',
            );
          }

          // Idempotência estrita (entrega at-least-once do SQS): se a reunião já
          // está COMPLETED com exatamente o mesmo estado, retorna 200 OK sem reescrever.
          const sameActionItems =
            existing.actionItems.length === normalizedActionItems.length &&
            existing.actionItems.every(
              (item, idx) =>
                item.type === normalizedActionItems[idx].type &&
                item.description === normalizedActionItems[idx].description &&
                (item.timestampSeconds ?? null) ===
                  normalizedActionItems[idx].timestampSeconds,
            );
          const sameAudioUrl =
            !dto.audioUrl || existing.audioUrl === dto.audioUrl;
          const sameScorecard =
            dto.scorecardResults === undefined ||
            JSON.stringify(existing.scorecardResults ?? null) ===
              JSON.stringify(dto.scorecardResults);
          const sameSegments =
            dto.transcriptSegments === undefined ||
            JSON.stringify(existing.transcriptSegments ?? null) ===
              JSON.stringify(dto.transcriptSegments);
          const sameObjections =
            dto.objections === undefined ||
            JSON.stringify(existing.objections ?? null) ===
              JSON.stringify(dto.objections);
          const sameTalkMetrics =
            dto.talkMetrics === undefined ||
            JSON.stringify(existing.talkMetrics ?? null) ===
              JSON.stringify(dto.talkMetrics);
          const sameDealHealth =
            dto.dealHealth === undefined ||
            JSON.stringify(existing.dealHealth ?? null) ===
              JSON.stringify(dto.dealHealth);
          const sameCoachingRewrites =
            dto.coachingRewrites === undefined ||
            JSON.stringify(existing.coachingRewrites ?? null) ===
              JSON.stringify(dto.coachingRewrites);
          const sameHandoffAudit =
            dto.handoffAudit === undefined ||
            JSON.stringify(existing.handoffAudit ?? null) ===
              JSON.stringify(dto.handoffAudit);
          const sameWhatsappKit =
            dto.whatsappKit === undefined ||
            JSON.stringify(existing.whatsappKit ?? null) ===
              JSON.stringify(dto.whatsappKit);
          const isDuplicateDelivery =
            existing.status === MeetingStatus.COMPLETED &&
            targetStatus === MeetingStatus.COMPLETED &&
            sameAudioUrl &&
            sameScorecard &&
            sameSegments &&
            sameObjections &&
            sameTalkMetrics &&
            sameDealHealth &&
            sameCoachingRewrites &&
            sameHandoffAudit &&
            sameWhatsappKit &&
            existing.complianceScore !== null &&
            Number(existing.complianceScore.score) === resolvedScore &&
            (existing.complianceScore.notes ?? null) === resolvedNotes &&
            sameActionItems;

          if (isDuplicateDelivery) {
            return {
              ownerUserId: existing.userId,
              organizationId: existing.organizationId,
              meetingCaseId: existing.caseId ?? null,
              alreadyUpToDate: true,
              enqueuedWebhooks: 0,
            };
          }

          const computedBilledMinutes =
            existing.billedMinutes !== null &&
            existing.billedMinutes !== undefined
              ? existing.billedMinutes
              : targetStatus === MeetingStatus.COMPLETED
                ? (() => {
                    const maxEndSec = (dto.transcriptSegments ?? []).reduce(
                      (max, seg) =>
                        typeof seg.endSeconds === 'number' &&
                        seg.endSeconds > max
                          ? seg.endSeconds
                          : max,
                      0,
                    );
                    const totalSec = Math.max(
                      maxEndSec,
                      typeof dto.durationSeconds === 'number' &&
                        Number.isFinite(dto.durationSeconds)
                        ? dto.durationSeconds
                        : 0,
                    );
                    return Math.max(1, Math.ceil(totalSec / 60));
                  })()
                : null;

          await tx.meeting.update({
            where: { id: dto.meetingId },
            data: {
              status: targetStatus,
              ...(targetStatus === MeetingStatus.COMPLETED
                ? { analyzedAt: new Date() }
                : {}),
              ...(existing.billedMinutes === null &&
              computedBilledMinutes !== null
                ? { billedMinutes: computedBilledMinutes }
                : {}),
              ...(dto.audioUrl ? { audioUrl: dto.audioUrl } : {}),
              ...(dto.scorecardResults !== undefined
                ? {
                    scorecardResults:
                      dto.scorecardResults as unknown as Prisma.InputJsonValue,
                  }
                : {}),
              ...(dto.transcriptSegments !== undefined
                ? {
                    transcriptSegments:
                      dto.transcriptSegments as unknown as Prisma.InputJsonValue,
                  }
                : {}),
              ...(dto.proceduralIncidents !== undefined
                ? {
                    proceduralIncidents:
                      dto.proceduralIncidents as unknown as Prisma.InputJsonValue,
                  }
                : {}),
              ...(dto.objections !== undefined
                ? {
                    objections:
                      dto.objections as unknown as Prisma.InputJsonValue,
                  }
                : {}),
              ...(dto.talkMetrics !== undefined
                ? {
                    talkMetrics:
                      dto.talkMetrics as unknown as Prisma.InputJsonValue,
                  }
                : {}),
              ...(dto.dealHealth !== undefined
                ? {
                    dealHealth:
                      dto.dealHealth as unknown as Prisma.InputJsonValue,
                  }
                : {}),
              ...(dto.coachingRewrites !== undefined
                ? {
                    coachingRewrites:
                      dto.coachingRewrites as unknown as Prisma.InputJsonValue,
                  }
                : {}),
              ...(dto.handoffAudit !== undefined
                ? {
                    handoffAudit:
                      dto.handoffAudit as unknown as Prisma.InputJsonValue,
                  }
                : {}),
              ...(dto.whatsappKit !== undefined
                ? {
                    whatsappKit:
                      dto.whatsappKit as unknown as Prisma.InputJsonValue,
                  }
                : {}),
              ...(effectiveTelemetry !== undefined ||
              dto.promptVersion !== undefined ||
              dto.keyFacts !== undefined ||
              dto.legalTopics !== undefined
                ? {
                    aiTelemetry: {
                      ...(effectiveTelemetry
                        ? {
                            sttProvider: effectiveTelemetry.sttProvider,
                            modelId: effectiveTelemetry.modelId,
                            deepgramSeconds: effectiveTelemetry.deepgramSeconds,
                            inputTokens: effectiveTelemetry.inputTokens,
                            outputTokens: effectiveTelemetry.outputTokens,
                            discardedUnverifiedPromisesCount:
                              effectiveTelemetry.discardedUnverifiedPromisesCount,
                            stageTimingsMs: effectiveTelemetry.stageTimingsMs,
                          }
                        : {}),
                      ...(dto.promptVersion
                        ? { promptVersion: dto.promptVersion }
                        : {}),
                      ...(dto.keyFacts ? { keyFacts: dto.keyFacts } : {}),
                      ...(dto.legalTopics
                        ? { legalTopics: dto.legalTopics }
                        : {}),
                    } as unknown as Prisma.InputJsonValue,
                  }
                : {}),
            },
          });

          await tx.complianceScore.upsert({
            where: { meetingId: dto.meetingId },
            update: {
              score: resolvedScore,
              notes: resolvedNotes,
            },
            create: {
              meetingId: dto.meetingId,
              score: resolvedScore,
              notes: resolvedNotes,
            },
          });

          await tx.actionItem.deleteMany({
            where: { meetingId: dto.meetingId },
          });

          if (normalizedActionItems.length > 0) {
            await tx.actionItem.createMany({
              data: normalizedActionItems,
            });
          }

          // Transactional Outbox: enfileira entregas de webhook na MESMA transação do COMPLETED.
          let enqueuedCount = 0;
          if (
            this.webhooksService &&
            targetStatus === MeetingStatus.COMPLETED
          ) {
            enqueuedCount =
              await this.webhooksService.enqueueForMeetingInTransaction(
                tx,
                existing.organizationId,
                {
                  id: dto.meetingId,
                  title: existing.title,
                  status: targetStatus,
                  meetingType: dto.type ?? null,
                  complianceScore: resolvedScore,
                  summary: resolvedNotes,
                  actionItems: serializedActionItems.map(
                    ({ type, description }) => ({ type, description }),
                  ),
                },
              );
          }

          return {
            ownerUserId: existing.userId,
            organizationId: existing.organizationId,
            meetingCaseId: existing.caseId ?? null,
            alreadyUpToDate: false,
            enqueuedWebhooks: enqueuedCount,
            newlyBilledMinutes:
              existing.billedMinutes === null && computedBilledMinutes !== null
                ? computedBilledMinutes
                : 0,
          };
        });

      if (alreadyUpToDate) {
        this.logger.log(
          `[AWS Webhook Idempotente] meetingId=${dto.meetingId} já está COMPLETED com os mesmos dados — retornando 200 OK.`,
        );
        return { meetingId: dto.meetingId };
      }

      if (
        this.quotaService &&
        targetStatus === MeetingStatus.COMPLETED &&
        newlyBilledMinutes &&
        newlyBilledMinutes > 0
      ) {
        await this.quotaService
          .debitCreditMinutesIfNeeded({
            organizationId,
            meetingId: dto.meetingId,
            billedMinutes: newlyBilledMinutes,
          })
          .catch((err: unknown) => {
            this.logger.warn(
              `[CreditDebit] Falha não bloqueante ao debitar créditos pré-pagos meetingId=${dto.meetingId}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          });
      }

      this.logger.log(
        `[AWS Webhook Salvo com Sucesso] meetingId=${dto.meetingId} | score=${resolvedScore} | itens=${normalizedActionItems.length} | outbox=${enqueuedWebhooks}`,
      );

      const secretRouting =
        meetingCaseId && this.caseAccess
          ? await this.caseAccess
              .getCaseSecretRouting(meetingCaseId, organizationId)
              .catch(() => undefined)
          : undefined;

      this.meetingsGateway.emitMeetingAnalyzed(
        ownerUserId,
        organizationId,
        {
          meetingId: dto.meetingId,
          status: targetStatus,
          complianceScore: resolvedScore,
          type: dto.type ?? null,
          notes: resolvedNotes,
          actionItems: serializedActionItems,
          ...(dto.audioUrl ? { audioUrl: dto.audioUrl } : {}),
          ...(dto.scorecardResults !== undefined
            ? { scorecardResults: dto.scorecardResults }
            : {}),
          ...(dto.objections !== undefined ? { objections: dto.objections } : {}),
          ...(dto.transcriptSegments !== undefined
            ? { transcriptSegments: dto.transcriptSegments }
            : {}),
          ...(dto.talkMetrics !== undefined
            ? { talkMetrics: dto.talkMetrics }
            : {}),
          ...(dto.dealHealth !== undefined ? { dealHealth: dto.dealHealth } : {}),
          ...(dto.coachingRewrites !== undefined
            ? { coachingRewrites: dto.coachingRewrites }
            : {}),
          ...(dto.handoffAudit !== undefined
            ? { handoffAudit: dto.handoffAudit }
            : {}),
          ...(dto.whatsappKit !== undefined
            ? { whatsappKit: dto.whatsappKit }
            : {}),
        },
        secretRouting?.isSecretJustice
          ? {
              isSecretJustice: true,
              authorizedMemberUserIds: secretRouting.memberUserIds,
            }
          : undefined,
      );

      // Sinal leve em memória para o worker durável do Outbox disparar quase instantaneamente.
      if (enqueuedWebhooks > 0) {
        this.webhookOutboxWorker?.triggerSoon();
      }

      const legacySalesEnabled =
        process.env.ENABLE_LEGACY_SALES_WORKERS === 'true';

      // Gera propostas de ações pós-call (legado vendas — somente se flag explícita estiver ativa)
      if (
        legacySalesEnabled &&
        this.actionsService &&
        targetStatus === MeetingStatus.COMPLETED
      ) {
        await this.actionsService
          .generateProposalsForMeeting(dto.meetingId)
          .catch((err) => {
            this.logger.warn(
              `Falha ao gerar propostas de ações pós-call para meetingId=${dto.meetingId}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          });
      }

      // Indexa transcrição em chunks de ProspectAccount (legado vendas — somente se flag estiver ativa)
      if (
        legacySalesEnabled &&
        this.semanticMemory &&
        targetStatus === MeetingStatus.COMPLETED
      ) {
        await this.semanticMemory
          .indexMeetingTranscript(dto.meetingId)
          .catch((err) => {
            this.logger.warn(
              `Falha não bloqueante ao indexar memória semântica de meetingId=${dto.meetingId}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          });
      }

      // Retenção Efêmera Jurídica: se o processo exige IMMEDIATE_AFTER_TRANSCRIPT,
      // apaga imediatamente o vídeo/áudio do S3 preservando a transcrição no banco.
      if (
        targetStatus === MeetingStatus.COMPLETED &&
        this.mediaRetentionWorker
      ) {
        const linkedMeeting = await this.prisma.meeting.findUnique({
          where: { id: dto.meetingId },
          select: {
            id: true,
            organizationId: true,
            userId: true,
            caseId: true,
            mediaPurgedAt: true,
            legalCase: { select: { mediaRetentionPolicy: true } },
          },
        });
        if (
          linkedMeeting?.caseId &&
          !linkedMeeting.mediaPurgedAt &&
          linkedMeeting.legalCase?.mediaRetentionPolicy ===
            MediaRetentionPolicy.IMMEDIATE_AFTER_TRANSCRIPT
        ) {
          await this.mediaRetentionWorker
            .purgeMeetingMedia({
              meetingId: linkedMeeting.id,
              organizationId: linkedMeeting.organizationId,
              userId: linkedMeeting.userId,
              caseId: linkedMeeting.caseId,
              reason: MediaRetentionPolicy.IMMEDIATE_AFTER_TRANSCRIPT,
            })
            .catch((err) => {
              this.logger.warn(
                `Falha ao aplicar purga imediata de mídia para meetingId=${dto.meetingId}: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            });
        }
      }

      if (this.usageLedgerService && targetStatus === MeetingStatus.COMPLETED) {
        const tel = dto.aiTelemetry;
        const maxEndSec = (dto.transcriptSegments ?? []).reduce(
          (max, seg) =>
            typeof seg.endSeconds === 'number' && seg.endSeconds > max
              ? seg.endSeconds
              : max,
          0,
        );
        await this.usageLedgerService
          .recordUsage({
            organizationId,
            meetingId: dto.meetingId,
            eventType: UsageEventType.MEETING_ANALYSIS,
            modelId: tel?.modelId ?? null,
            audioSeconds: tel?.deepgramSeconds ?? Math.round(maxEndSec),
            inputTokens: tel?.inputTokens ?? 0,
            outputTokens: tel?.outputTokens ?? 0,
            stageTimingsMs: tel?.stageTimingsMs ?? null,
            discardedPromisesCount: tel?.discardedUnverifiedPromisesCount ?? 0,
            checkKillSwitch: true,
          })
          .catch((err) => {
            this.logger.warn(
              `Falha ao gravar usage_ledger da reunião ${dto.meetingId}: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
      }
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.error(`Webhook failed for meeting ${dto.meetingId}`, error);
      throw new InternalServerErrorException('Could not process webhook');
    }

    return { meetingId: dto.meetingId };
  }

  async generateFollowUpEmail(
    id: string,
    actor: AuthenticatedUser,
    dto: GenerateFollowUpEmailDto,
  ): Promise<FollowUpEmailResponse> {
    const meeting = await this.prisma.meeting.findFirst({
      where: { id, organizationId: actor.organizationId },
      include: {
        user: { select: { id: true, name: true, email: true } },
        organization: { select: { name: true, plan: true } },
        playbook: { select: { id: true, name: true, methodology: true } },
        complianceScore: { select: { score: true, notes: true } },
        actionItems: {
          orderBy: { createdAt: 'asc' },
          select: { type: true, description: true },
        },
      },
    });

    if (!meeting) {
      throw new NotFoundException(`Meeting ${id} not found`);
    }

    if (meeting.caseId && this.caseAccess) {
      await this.caseAccess.assertCanReadCase(actor, meeting.caseId);
    } else if (actor.role !== UserRole.MANAGER && meeting.userId !== actor.id) {
      throw new ForbiddenException(
        'Você só tem permissão para gerar e-mails das próprias reuniões.',
      );
    }

    if (meeting.status !== MeetingStatus.COMPLETED) {
      throw new BadRequestException(
        'O e-mail de follow-up só pode ser gerado após a conclusão da análise da reunião.',
      );
    }

    const tone: FollowUpTone = dto.tone ?? 'CONSULTATIVE';
    const cached = parseFollowUpEmail(meeting.followUpEmail);
    if (!dto.regenerate && cached && cached.tone === tone) {
      return {
        ...cached,
        cached: true,
      };
    }

    const modelId =
      toAwsPlanMeta(meeting.organization.plan) === 'ENTERPRISE'
        ? this.bedrockModelEnterprise
        : this.bedrockModelBasic;

    const scorecard = parseScorecardResults(meeting.scorecardResults);
    const objections = parseObjections(meeting.objections);
    const handoffAudit = parseHandoffAudit(meeting.handoffAudit);
    const segments = parseTranscriptSegments(meeting.transcriptSegments);

    const actionItemsBlock =
      meeting.actionItems.length > 0
        ? meeting.actionItems
            .map((item, idx) => `${idx + 1}. [${item.type}] ${item.description}`)
            .join('\n')
        : 'Nenhum item de ação registrado.';

    const scorecardBlock =
      scorecard && scorecard.length > 0
        ? scorecard
            .map(
              (c) =>
                `- ${c.title}: ${c.met ? 'Atendido' : 'Pendente'} (${c.score}/100)${c.evidence ? ` — ${c.evidence}` : ''}`,
            )
            .join('\n')
        : 'Análise geral sem playbook específico.';

    const objectionsBlock =
      objections && objections.length > 0
        ? objections
            .map(
              (o) =>
                `- [${o.category} | ${o.severity ?? 'MEDIUM'}] ${o.objection}${o.handlingFeedback ? ` (Contorno: ${o.handlingFeedback})` : ''}`,
            )
            .join('\n')
        : 'Nenhuma objeção crítica registrada.';

    const promisesBlock =
      handoffAudit && handoffAudit.promises.length > 0
        ? handoffAudit.promises
            .map(
              (p) =>
                `- [${p.category} | Risco ${p.riskLevel}] ${p.promise}${p.alertNote ? ` — Alerta: ${p.alertNote}` : ''}`,
            )
            .join('\n')
        : 'Nenhuma promessa específica registrada.';

    const transcriptExcerpts =
      segments && segments.length > 0
        ? segments
            .slice(0, 14)
            .map((s) => `${s.speaker ? `[${s.speaker}] ` : ''}${s.text}`)
            .join('\n')
            .slice(0, 2400)
        : 'Transcrição por trechos indisponível.';

    const prompt = [
      'Você é um especialista sênior em vendas B2B e redação comercial em português do Brasil.',
      'Gere um e-mail de follow-up pronto para envio ao cliente com base nos dados reais desta reunião.',
      `Diretriz de tom (${tone}): ${TONE_INSTRUCTIONS[tone]}`,
      '',
      'Dados da reunião:',
      `- Título: ${meeting.title}`,
      `- Vendedor responsável: ${meeting.user.name} (${meeting.organization.name})`,
      `- Score de conformidade: ${meeting.complianceScore ? Number(meeting.complianceScore.score) : 'N/A'}/100`,
      `- Resumo / Notas da análise: ${meeting.complianceScore?.notes ?? 'Sem notas adicionais.'}`,
      `- Playbook utilizado: ${meeting.playbook ? `${meeting.playbook.name} (${meeting.playbook.methodology})` : 'Nenhum'}`,
      '',
      'Itens de ação identificados:',
      actionItemsBlock,
      '',
      'Objeções levantadas pelo cliente (enderece com sutileza e clareza no follow-up):',
      objectionsBlock,
      '',
      'Promessas e compromissos assumidos (alinhe exatamente o que foi combinado, sem exagerar):',
      promisesBlock,
      '',
      'Highlights do scorecard:',
      scorecardBlock,
      '',
      'Trechos-chave da transcrição:',
      transcriptExcerpts,
      '',
      'Regras obrigatórias de saída:',
      '1. Responda EXCLUSIVAMENTE com um JSON válido no formato: {"subject": "...", "body": "..."}',
      '2. Não inclua markdown, explicações ou texto fora do JSON.',
      '3. Escreva em português do Brasil natural, profissional e pronto para copiar e enviar.',
      '4. Use quebras de linha (\\n) no campo "body" para separar saudação, resumo, próximos passos e assinatura.',
    ].join('\n');

    let rawText = '';
    try {
      const response = await this.bedrock.send(
        new ConverseCommand({
          modelId,
          messages: [
            {
              role: 'user',
              content: [{ text: prompt }],
            },
          ],
          inferenceConfig: {
            maxTokens: 1200,
            temperature: 0.4,
          },
        }),
      );

      const contentBlocks = response.output?.message?.content ?? [];
      rawText = contentBlocks
        .map((block) => ('text' in block && typeof block.text === 'string' ? block.text : ''))
        .join('')
        .trim();

      if (this.usageLedgerService) {
        await this.usageLedgerService
          .recordUsage({
            organizationId: actor.organizationId,
            meetingId: meeting.id,
            eventType: UsageEventType.FOLLOWUP_EMAIL,
            modelId,
            inputTokens: response.usage?.inputTokens ?? 0,
            outputTokens: response.usage?.outputTokens ?? 0,
          })
          .catch(() => undefined);
      }
    } catch (error) {
      this.logger.error(
        `Falha ao invocar Bedrock (${modelId}) para follow-up da reunião ${id}`,
        error,
      );
      throw new InternalServerErrorException(
        'Não foi possível gerar o e-mail de follow-up com a IA no momento.',
      );
    }

    const parsed = this.extractEmailJson(rawText);
    const stored: FollowUpEmailStored = {
      tone,
      subject: parsed.subject,
      body: parsed.body,
      generatedAt: new Date().toISOString(),
    };

    await this.prisma.meeting.update({
      where: { id: meeting.id },
      data: {
        followUpEmail: stored as unknown as Prisma.InputJsonValue,
      },
    });

    return {
      ...stored,
      cached: false,
    };
  }

  async linkMeetingToCase(
    id: string,
    actor: AuthenticatedUser,
    dto: LinkMeetingCaseDto,
    req?: Request,
  ) {
    const meeting = await this.prisma.meeting.findFirst({
      where: { id, organizationId: actor.organizationId },
      select: { id: true, userId: true, caseId: true },
    });
    if (!meeting) {
      throw new NotFoundException(`Meeting ${id} not found`);
    }
    if (meeting.caseId && this.caseAccess) {
      await this.caseAccess.assertCanWriteCase(actor, meeting.caseId);
    } else if (actor.role !== UserRole.MANAGER && meeting.userId !== actor.id) {
      throw new ForbiddenException(
        'Você só pode alterar o vínculo das próprias gravações.',
      );
    }

    if (dto.caseId && this.caseAccess) {
      await this.caseAccess.assertCanWriteCase(actor, dto.caseId);
    }

    const updated = await this.prisma.meeting.update({
      where: { id: meeting.id },
      data: {
        ...(dto.caseId !== undefined ? { caseId: dto.caseId } : {}),
        ...(dto.hearingLabel !== undefined
          ? { hearingLabel: dto.hearingLabel?.trim() || null }
          : {}),
      },
      select: { id: true, caseId: true, hearingLabel: true },
    });

    if (dto.caseId && this.caseAccess) {
      await this.caseAccess
        .recordAudit({
          organizationId: actor.organizationId,
          caseId: dto.caseId,
          userId: actor.id,
          action: CaseAuditAction.UPLOAD_HEARING,
          resourceType: 'HEARING',
          resourceId: meeting.id,
          req,
          metadata: {
            linkedExisting: true,
            hearingLabel: updated.hearingLabel,
          },
        })
        .catch(() => undefined);
    }

    return updated;
  }

  /**
   * Motor de SLA de Próximo Passo (Métrica Norte):
   * Avalia reuniões COMPLETED (excluindo isDemo=true) dos últimos 30 dias.
   * Critérios: (1) próximo passo datado e (2) ação/follow-up aprovada em até 60 min após análise.
   */
  async getSlaOverview(actor: AuthenticatedUser) {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const nowMs = Date.now();

    const meetings = await this.prisma.meeting.findMany({
      where: {
        organizationId: actor.organizationId,
        status: MeetingStatus.COMPLETED,
        isDemo: false,
        createdAt: { gte: thirtyDaysAgo },
        ...(actor.role === UserRole.SELLER ? { userId: actor.id } : {}),
        OR: [
          { caseId: null },
          { legalCase: { isSecretJustice: false } },
          {
            legalCase: {
              members: { some: { userId: actor.id } },
            },
          },
        ],
      },
      select: {
        id: true,
        title: true,
        userId: true,
        analyzedAt: true,
        updatedAt: true,
        dealHealth: true,
        user: { select: { id: true, name: true } },
        prospectAccount: { select: { name: true } },
        proposedActions: {
          select: {
            id: true,
            type: true,
            status: true,
            approvedAt: true,
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });

    let metCount = 0;
    let atRiskCount = 0;
    let breachedCount = 0;

    const pendingAlerts: Array<{
      meetingId: string;
      title: string;
      sellerName: string;
      prospectAccountName: string | null;
      analyzedAt: string;
      minutesSinceAnalysis: number;
      slaStatus: 'AT_RISK' | 'BREACHED';
      missingNextStep: boolean;
      missingApproval: boolean;
      pendingActionsCount: number;
    }> = [];

    const sellerStats = new Map<
      string,
      {
        userId: string;
        sellerName: string;
        total: number;
        met: number;
        breached: number;
      }
    >();

    for (const m of meetings) {
      const refTime = m.analyzedAt ?? m.updatedAt;
      const minutesSinceAnalysis = Math.max(
        0,
        Math.round((nowMs - refTime.getTime()) / 60_000),
      );

      const dealHealth = parseDealHealth(m.dealHealth);
      const hasDatedMapStep = Boolean(
        dealHealth?.mutualActionPlan?.some(
          (step) =>
            typeof step.dueDateText === 'string' &&
            step.dueDateText.trim().length > 0,
        ),
      );
      const hasTaskAction = m.proposedActions.some(
        (a) =>
          a.type === ProposedActionType.CRM_CREATE_TASK ||
          a.type === ProposedActionType.NEXT_MEETING_TASK,
      );
      const hasNextStep = hasDatedMapStep || hasTaskAction;

      const hasApprovalWithin1h = m.proposedActions.some((a) => {
        if (
          a.status !== ProposedActionStatus.APPROVED &&
          a.status !== ProposedActionStatus.EXECUTED &&
          a.status !== ProposedActionStatus.EXECUTING
        ) {
          return false;
        }
        if (!a.approvedAt) return true;
        const diffMin = (a.approvedAt.getTime() - refTime.getTime()) / 60_000;
        return diffMin <= 60;
      });

      const pendingActionsCount = m.proposedActions.filter(
        (a) =>
          a.status === ProposedActionStatus.PROPOSED ||
          a.status === ProposedActionStatus.FAILED,
      ).length;

      let slaStatus: 'MET' | 'AT_RISK' | 'BREACHED';
      if (hasNextStep && hasApprovalWithin1h) {
        slaStatus = 'MET';
        metCount += 1;
      } else if (minutesSinceAnalysis < 60) {
        slaStatus = 'AT_RISK';
        atRiskCount += 1;
        pendingAlerts.push({
          meetingId: m.id,
          title: m.title,
          sellerName: m.user.name,
          prospectAccountName: m.prospectAccount?.name ?? null,
          analyzedAt: refTime.toISOString(),
          minutesSinceAnalysis,
          slaStatus: 'AT_RISK',
          missingNextStep: !hasNextStep,
          missingApproval: !hasApprovalWithin1h,
          pendingActionsCount,
        });
      } else {
        slaStatus = 'BREACHED';
        breachedCount += 1;
        pendingAlerts.push({
          meetingId: m.id,
          title: m.title,
          sellerName: m.user.name,
          prospectAccountName: m.prospectAccount?.name ?? null,
          analyzedAt: refTime.toISOString(),
          minutesSinceAnalysis,
          slaStatus: 'BREACHED',
          missingNextStep: !hasNextStep,
          missingApproval: !hasApprovalWithin1h,
          pendingActionsCount,
        });
      }

      const cur = sellerStats.get(m.userId) ?? {
        userId: m.userId,
        sellerName: m.user.name,
        total: 0,
        met: 0,
        breached: 0,
      };
      cur.total += 1;
      if (slaStatus === 'MET') cur.met += 1;
      if (slaStatus === 'BREACHED') cur.breached += 1;
      sellerStats.set(m.userId, cur);
    }

    const totalEvaluated = meetings.length;
    const northStarPct =
      totalEvaluated > 0 ? Math.round((metCount / totalEvaluated) * 100) : 100;

    return {
      northStarPct,
      totalEvaluated,
      metCount,
      atRiskCount,
      breachedCount,
      pendingAlerts: pendingAlerts.slice(0, 15),
      ...(actor.role === UserRole.MANAGER
        ? {
            bySeller: Array.from(sellerStats.values()).map((s) => ({
              ...s,
              northStarPct:
                s.total > 0 ? Math.round((s.met / s.total) * 100) : 100,
            })),
          }
        : {}),
    };
  }

  private async assertCanAccessMeetingForReview(
    meetingId: string,
    actor: AuthenticatedUser,
  ) {
    const meeting = await this.prisma.meeting.findFirst({
      where: { id: meetingId, organizationId: actor.organizationId },
      select: {
        id: true,
        organizationId: true,
        userId: true,
        caseId: true,
        transcriptSegments: true,
        speakerLabels: true,
        citationReviews: true,
        legalCase: {
          select: {
            area: true,
          },
        },
      },
    });

    if (!meeting) {
      throw new NotFoundException(`Meeting ${meetingId} not found`);
    }

    if (meeting.caseId && this.caseAccess) {
      await this.caseAccess.assertCanWriteCase(actor, meeting.caseId);
    } else if (actor.role !== UserRole.MANAGER && meeting.userId !== actor.id) {
      throw new ForbiddenException(
        'Você só tem permissão para revisar as próprias audiências.',
      );
    }

    return meeting;
  }

  async updateSpeakers(
    meetingId: string,
    actor: AuthenticatedUser,
    dto: UpdateSpeakersDto,
    req?: Request,
  ) {
    const meeting = await this.assertCanAccessMeetingForReview(
      meetingId,
      actor,
    );

    if (!dto.speakers || typeof dto.speakers !== 'object') {
      throw new BadRequestException('Informe o mapa de depoentes (speakers).');
    }

    const sanitized: SpeakerLabelsMap = {};
    for (const [rawKey, entry] of Object.entries(dto.speakers)) {
      const speakerKey = rawKey.trim();
      if (!speakerKey || !entry || typeof entry !== 'object') {
        continue;
      }
      if (!isValidSpeakerLegalRole(entry.role)) {
        throw new BadRequestException(
          `Papel jurídico inválido para "${speakerKey}": ${String(entry.role)}.`,
        );
      }
      const name =
        typeof entry.name === 'string' && entry.name.trim()
          ? entry.name.trim().slice(0, 120)
          : undefined;
      const notes =
        typeof entry.notes === 'string' && entry.notes.trim()
          ? entry.notes.trim().slice(0, 240)
          : undefined;
      sanitized[speakerKey] = {
        ...(name ? { name } : {}),
        role: entry.role,
        // Peso probatório derivado exclusivamente no servidor
        evidentiaryWeight: deriveEvidentiaryWeight(entry.role),
        ...(notes ? { notes } : {}),
      };
    }

    await this.prisma.meeting.update({
      where: { id: meeting.id },
      data: {
        speakerLabels:
          Object.keys(sanitized).length > 0
            ? (sanitized as unknown as Prisma.InputJsonValue)
            : Prisma.JsonNull,
      },
    });

    // Sincroniza prefixos de falante em meeting_transcript_chunks (sem reexecutar transcrição/embeddings)
    try {
      const chunks = await this.prisma.meetingTranscriptChunk.findMany({
        where: {
          meetingId: meeting.id,
          organizationId: actor.organizationId,
        },
        select: { id: true, content: true },
      });

      if (chunks.length > 0) {
        for (const chunk of chunks) {
          let nextContent = chunk.content;
          for (const [speakerKey, labelEntry] of Object.entries(sanitized)) {
            const replacement = formatSpeakerChunkPrefix(
              labelEntry,
              meeting.legalCase?.area,
            );
            nextContent = nextContent.replaceAll(
              `[${speakerKey}]`,
              replacement,
            );
          }
          if (nextContent !== chunk.content) {
            await this.prisma.meetingTranscriptChunk.update({
              where: { id: chunk.id },
              data: { content: nextContent },
            });
          }
        }
      }
    } catch (error) {
      this.logger.warn(
        `[SpeakerSync] Não foi possível sincronizar chunks para meetingId=${meeting.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    if (meeting.caseId && this.caseAccess) {
      await this.caseAccess
        .recordAudit({
          organizationId: actor.organizationId,
          caseId: meeting.caseId,
          userId: actor.id,
          action: CaseAuditAction.LABEL_SPEAKERS,
          resourceType: 'HEARING',
          resourceId: meeting.id,
          req,
          metadata: {
            labeledCount: Object.keys(sanitized).length,
          },
        })
        .catch(() => undefined);
    }

    const speakerSamples = extractSpeakerSamples(
      meeting.transcriptSegments,
      sanitized,
    );
    const speakerProgress = computeSpeakerProgress(
      meeting.transcriptSegments,
      sanitized,
    );

    return {
      meetingId: meeting.id,
      speakerLabels: Object.keys(sanitized).length > 0 ? sanitized : null,
      speakerSamples,
      speakerProgress,
    };
  }

  async updateTranscriptSegment(
    meetingId: string,
    segmentId: string,
    actor: AuthenticatedUser,
    dto: UpdateTranscriptSegmentDto,
    req?: Request,
  ) {
    const meeting = await this.assertCanAccessMeetingForReview(
      meetingId,
      actor,
    );

    const segments = normalizeTranscriptSegments(meeting.transcriptSegments);
    if (!segments || segments.length === 0) {
      throw new NotFoundException(
        'Esta audiência não possui segmentos de transcrição.',
      );
    }

    const index = segments.findIndex((seg) => seg.id === segmentId);
    if (index < 0) {
      throw new NotFoundException(`Segmento "${segmentId}" não encontrado.`);
    }

    const current = { ...segments[index] };
    const nowIso = new Date().toISOString();
    const reviewerUser = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { name: true, email: true },
    });
    const actorName =
      reviewerUser?.name?.trim() || reviewerUser?.email || 'Usuário';

    let editedFlag = false;
    let verifiedFlag = false;

    if (dto.restoreOriginal === true) {
      if (current.originalText) {
        current.text = current.originalText;
      }
      delete current.originalText;
      delete current.editedByUserId;
      delete current.editedByName;
      delete current.editedAt;
      if (dto.markReviewed !== true) {
        delete current.humanReviewed;
        delete current.reviewedByUserId;
        delete current.reviewedByName;
        delete current.reviewedAt;
      }
      editedFlag = true;
    } else if (typeof dto.text === 'string') {
      const nextText = dto.text.trim();
      if (!nextText) {
        throw new BadRequestException(
          'O texto do segmento não pode ficar vazio.',
        );
      }
      if (nextText !== current.text) {
        if (!current.originalText) {
          current.originalText = current.text;
        }
        current.text = nextText;
        current.editedByUserId = actor.id;
        current.editedByName = actorName;
        current.editedAt = nowIso;
        editedFlag = true;

        // Se o segmento foi editado e não veio markReviewed: true, exige re-conferência
        if (dto.markReviewed !== true) {
          delete current.humanReviewed;
          delete current.reviewedByUserId;
          delete current.reviewedByName;
          delete current.reviewedAt;
        }
      }
    }

    if (typeof dto.markReviewed === 'boolean') {
      verifiedFlag = true;
      if (dto.markReviewed) {
        current.humanReviewed = true;
        current.reviewedByUserId = actor.id;
        current.reviewedByName = actorName;
        current.reviewedAt = nowIso;
      } else {
        delete current.humanReviewed;
        delete current.reviewedByUserId;
        delete current.reviewedByName;
        delete current.reviewedAt;
      }
    }

    segments[index] = current;

    const transcriptEditsCount = segments.filter(
      (seg) => Boolean(seg.originalText && seg.originalText !== seg.text),
    ).length;
    const humanReviewedSegmentsCount = segments.filter(
      (seg) => seg.humanReviewed === true,
    ).length;

    await this.prisma.meeting.update({
      where: { id: meeting.id },
      data: {
        transcriptSegments: segments as unknown as Prisma.InputJsonValue,
        transcriptEditsCount,
        humanReviewedSegmentsCount,
      },
    });

    if (meeting.caseId && this.caseAccess) {
      if (editedFlag) {
        await this.caseAccess
          .recordAudit({
            organizationId: actor.organizationId,
            caseId: meeting.caseId,
            userId: actor.id,
            action: CaseAuditAction.EDIT_TRANSCRIPT,
            resourceType: 'HEARING',
            resourceId: meeting.id,
            req,
            metadata: {
              segmentId,
              restored: dto.restoreOriginal === true,
              markReviewed: dto.markReviewed === true,
            },
          })
          .catch(() => undefined);
      }
      if (verifiedFlag) {
        await this.caseAccess
          .recordAudit({
            organizationId: actor.organizationId,
            caseId: meeting.caseId,
            userId: actor.id,
            action: CaseAuditAction.VERIFY_SEGMENT,
            resourceType: 'HEARING',
            resourceId: meeting.id,
            req,
            metadata: {
              segmentId,
              verified: dto.markReviewed === true,
            },
          })
          .catch(() => undefined);
      }
    }

    return {
      meetingId: meeting.id,
      segment: current,
      transcriptEditsCount,
      humanReviewedSegmentsCount,
    };
  }

  async reviewCitation(
    meetingId: string,
    actor: AuthenticatedUser,
    dto: ReviewCitationDto,
    req?: Request,
  ) {
    const meeting = await this.assertCanAccessMeetingForReview(
      meetingId,
      actor,
    );

    const citationKey = dto.citationKey.trim();
    if (!citationKey) {
      throw new BadRequestException('Informe citationKey.');
    }

    const reviewerUser = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { name: true, email: true },
    });
    const actorName =
      reviewerUser?.name?.trim() || reviewerUser?.email || 'Usuário';
    const nowIso = new Date().toISOString();

    const currentMap: CitationReviewsMap =
      parseCitationReviews(meeting.citationReviews) ?? {};

    const entry: CitationReviewEntry = {
      verified: dto.verified,
      reviewedByUserId: actor.id,
      reviewedByName: actorName,
      reviewedAt: nowIso,
    };

    currentMap[citationKey] = entry;

    await this.prisma.meeting.update({
      where: { id: meeting.id },
      data: {
        citationReviews: currentMap as unknown as Prisma.InputJsonValue,
      },
    });

    if (meeting.caseId && this.caseAccess) {
      await this.caseAccess
        .recordAudit({
          organizationId: actor.organizationId,
          caseId: meeting.caseId,
          userId: actor.id,
          action: CaseAuditAction.VERIFY_SEGMENT,
          resourceType: 'HEARING',
          resourceId: meeting.id,
          req,
          metadata: {
            citationKey,
            verified: dto.verified,
          },
        })
        .catch(() => undefined);
    }

    return {
      meetingId: meeting.id,
      citationKey,
      review: entry,
      citationReviews: currentMap,
    };
  }

  private extractEmailJson(rawText: string): { subject: string; body: string } {
    const cleaned = rawText
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    const candidate =
      start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned;

    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      const subject =
        typeof parsed.subject === 'string' ? parsed.subject.trim() : '';
      const body = typeof parsed.body === 'string' ? parsed.body.trim() : '';

      if (!subject || !body) {
        throw new Error('Campos subject ou body vazios');
      }

      return { subject, body };
    } catch {
      this.logger.warn(
        'Resposta do Bedrock para follow-up não retornou JSON válido.',
      );
      throw new InternalServerErrorException(
        'A IA retornou um formato inesperado ao gerar o e-mail de follow-up.',
      );
    }
  }
}
