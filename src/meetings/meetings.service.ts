import { randomUUID } from 'node:crypto';
import {
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  BadRequestException,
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
import { ActionItemType, MeetingStatus, Prisma } from '@prisma/client';
import { WebhooksService } from '../integrations/webhooks.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AwsWebhookDto } from './dto/aws-webhook.dto.js';
import {
  CreateUploadUrlDto,
  MAX_FILE_SIZE_BYTES,
  UploadUrlResponse,
} from './dto/create-upload-url.dto.js';
import { MeetingsGateway } from './meetings.gateway.js';

const ALLOWED_CONTENT_TYPE = 'video/mp4';
const PRESIGNED_URL_TTL_SECONDS = 15 * 60;
const READ_PRESIGNED_URL_TTL_SECONDS = 60 * 60; // 1 hora para reprodução no player
export const STALE_PENDING_THRESHOLD_MS = 30 * 60 * 1000; // 30 minutos
const STALE_SWEEP_INTERVAL_MS = 10 * 60 * 1000; // 10 minutos
const DEFAULT_PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 50;

export interface MeetingListItem {
  id: string;
  title: string;
  status: MeetingStatus;
  createdAt: Date;
  complianceScore: number | null;
  meetingType: string | null;
  actionItemsCount: number;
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

export interface MeetingDetailResponse {
  id: string;
  title: string;
  scheduledAt: Date;
  videoUrl: string;
  audioUrl: string | null;
  status: MeetingStatus;
  userId: string;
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
    createdAt: Date;
    updatedAt: Date;
  }>;
}

@Injectable()
export class MeetingsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MeetingsService.name);
  private readonly s3: S3Client;
  private readonly bucket: string;
  private staleSweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly meetingsGateway: MeetingsGateway,
    config: ConfigService,
    @Optional() private readonly webhooksService?: WebhooksService,
  ) {
    this.bucket = config.getOrThrow<string>('S3_BUCKET_NAME');
    const accessKeyId = config.get<string>('AWS_ACCESS_KEY_ID');
    const secretAccessKey = config.get<string>('AWS_SECRET_ACCESS_KEY');
    const sessionToken = config.get<string>('AWS_SESSION_TOKEN');

    // Usa credenciais do .env quando definidas localmente; em produção (EC2/ECS) usa IAM Role.
    // requestChecksumCalculation: 'WHEN_REQUIRED' evita x-amz-checksum-crc32=AAAAAA== em Presigned URLs.
    this.s3 = new S3Client({
      region: config.getOrThrow<string>('AWS_REGION'),
      requestChecksumCalculation: 'WHEN_REQUIRED',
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

  async markStalePendingMeetings(userId?: string): Promise<number> {
    const cutoff = new Date(Date.now() - STALE_PENDING_THRESHOLD_MS);
    const result = await this.prisma.meeting.updateMany({
      where: {
        ...(userId ? { userId } : {}),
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

  async findAllByUser(
    userId: string,
    options?: { limit?: number; cursor?: string },
  ): Promise<PaginatedMeetingsResponse> {
    await this.markStalePendingMeetings(userId);

    const safeLimit = Math.min(
      MAX_PAGE_LIMIT,
      Math.max(1, options?.limit ?? DEFAULT_PAGE_LIMIT),
    );

    const rows = await this.prisma.meeting.findMany({
      where: { userId },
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
        createdAt: true,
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
      createdAt: row.createdAt,
      complianceScore:
        row.complianceScore !== null ? Number(row.complianceScore.score) : null,
      meetingType: extractMeetingTypeFromNotes(row.complianceScore?.notes),
      actionItemsCount: row._count.actionItems,
    }));

    return {
      items,
      nextCursor: hasMore ? items[items.length - 1].id : null,
    };
  }

  async removeById(id: string, userId: string): Promise<void> {
    const deleted = await this.prisma.meeting.deleteMany({
      where: { id, userId },
    });
    if (deleted.count === 0) {
      throw new NotFoundException(`Meeting ${id} not found`);
    }
  }

  async reprocessById(
    id: string,
    userId: string,
  ): Promise<ReprocessMeetingResponse> {
    const meeting = await this.prisma.meeting.findFirst({
      where: { id, userId },
      select: {
        id: true,
        status: true,
        videoUrl: true,
        createdAt: true,
      },
    });

    if (!meeting) {
      throw new NotFoundException(`Meeting ${id} not found`);
    }

    const isStalePending =
      meeting.status === MeetingStatus.PENDING &&
      Date.now() - meeting.createdAt.getTime() >= STALE_PENDING_THRESHOLD_MS;

    if (meeting.status !== MeetingStatus.FAILED && !isStalePending) {
      throw new BadRequestException(
        'Apenas reuniões com falha ou em processamento há mais de 30 minutos podem ser reprocessadas.',
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, plan: true },
    });

    if (!user) {
      throw new UnauthorizedException('Usuário não encontrado');
    }

    const key = `meetings/${userId}/${meeting.id}/original.mp4`;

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
          Metadata: { plan: user.plan },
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
        Metadata: { plan: user.plan },
      });

      const uploadUrl = await getSignedUrl(this.s3, command, {
        expiresIn: PRESIGNED_URL_TTL_SECONDS,
        unsignableHeaders: new Set(['x-amz-meta-plan']),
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
        },
      };
    }
  }

  async findOneById(
    id: string,
    userId: string,
  ): Promise<MeetingDetailResponse> {
    const meeting = await this.prisma.meeting.findFirst({
      where: { id, userId },
      include: {
        complianceScore: true,
        actionItems: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!meeting) {
      throw new NotFoundException(`Meeting ${id} not found`);
    }

    const signedVideoUrl = await this.generateReadPresignedUrl(
      meeting.videoUrl,
    );

    return {
      ...meeting,
      videoUrl: signedVideoUrl,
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
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      })),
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
        { expiresIn: READ_PRESIGNED_URL_TTL_SECONDS },
      );
    } catch (error) {
      this.logger.error(
        `Failed to generate read presigned URL for ${storedUrl}`,
        error,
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
    userId: string,
    dto: CreateUploadUrlDto,
  ): Promise<UploadUrlResponse> {
    // Defesa em profundidade: revalida mesmo com o ValidationPipe.
    if (!Number.isInteger(dto.fileSize) || dto.fileSize <= 0) {
      throw new BadRequestException('fileSize must be a positive integer');
    }
    if (dto.fileSize > MAX_FILE_SIZE_BYTES) {
      throw new HttpException(
        'File exceeds the 2GB limit',
        HttpStatus.PAYLOAD_TOO_LARGE,
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, plan: true },
    });
    if (!user) {
      throw new UnauthorizedException('User no longer exists');
    }

    const meetingId = randomUUID();
    // A chave é gerada pelo servidor: o cliente nunca controla o path no S3.
    const key = `meetings/${userId}/${meetingId}/original.mp4`;
    // O @aws-sdk/s3-request-presigner promove Metadata.plan para a query string
    // assinada (&x-amz-meta-plan=...). Enviar x-amz-meta-plan também como header
    // HTTP faz o S3 rejeitar o PUT com 403 AccessDenied (HeadersNotSigned).
    const requiredHeaders: Record<string, string> = {
      'Content-Type': ALLOWED_CONTENT_TYPE,
    };

    let uploadUrl: string;
    try {
      // ContentType, ContentLength e Metadata.plan (x-amz-meta-plan) entram
      // na assinatura SigV4: o S3 rejeita qualquer tentativa de adulterar o plano.
      uploadUrl = await getSignedUrl(
        this.s3,
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          ContentType: ALLOWED_CONTENT_TYPE,
          ContentLength: dto.fileSize,
          Metadata: { plan: user.plan },
        }),
        { expiresIn: PRESIGNED_URL_TTL_SECONDS },
      );
    } catch (error) {
      this.logger.error('Failed to generate presigned URL', error);
      throw new InternalServerErrorException('Could not generate upload URL');
    }

    try {
      // userId vem SEMPRE do JWT validado; nunca do corpo da requisição.
      await this.prisma.meeting.create({
        data: {
          id: meetingId,
          title: dto.title.trim(),
          scheduledAt: new Date(),
          videoUrl: `s3://${this.bucket}/${key}`,
          status: MeetingStatus.PENDING,
          userId,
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

    return {
      meetingId,
      uploadUrl,
      contentType: ALLOWED_CONTENT_TYPE,
      expiresInSeconds: PRESIGNED_URL_TTL_SECONDS,
      requiredHeaders,
    };
  }

  async processAwsWebhook(dto: AwsWebhookDto): Promise<{ meetingId: string }> {
    const resolvedScore = dto.complianceScore ?? dto.score;
    if (resolvedScore === undefined) {
      throw new BadRequestException(
        'Either complianceScore or score must be provided',
      );
    }

    this.logger.log(
      `[AWS Webhook Recebido] meetingId=${dto.meetingId} | status=${dto.status ?? 'COMPLETED'} | score=${resolvedScore} | type=${dto.type ?? 'N/A'} | actionItems=${JSON.stringify(dto.actionItems)}`,
    );

    const resolvedNotes =
      dto.notes ??
      dto.complianceNotes ??
      (dto.type ? `Categoria: ${dto.type}` : null);

    const normalizedActionItems = dto.actionItems
      .map((item) => {
        if (typeof item === 'string') {
          return {
            meetingId: dto.meetingId,
            type: ActionItemType.TASK,
            description: item.trim(),
          };
        }
        return {
          meetingId: dto.meetingId,
          type: item.type ?? ActionItemType.TASK,
          description: String(item.description ?? '').trim(),
        };
      })
      .filter((item) => item.description.length > 0);

    const targetStatus = dto.status ?? MeetingStatus.COMPLETED;

    try {
      const { ownerUserId, meetingTitle, alreadyUpToDate } =
        await this.prisma.$transaction(async (tx) => {
          const existing = await tx.meeting.findUnique({
            where: { id: dto.meetingId },
            select: {
              id: true,
              title: true,
              userId: true,
              status: true,
              audioUrl: true,
              complianceScore: {
                select: { score: true, notes: true },
              },
              actionItems: {
                select: { type: true, description: true },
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
                item.description === normalizedActionItems[idx].description,
            );
          const sameAudioUrl =
            !dto.audioUrl || existing.audioUrl === dto.audioUrl;
          const isDuplicateDelivery =
            existing.status === MeetingStatus.COMPLETED &&
            targetStatus === MeetingStatus.COMPLETED &&
            sameAudioUrl &&
            existing.complianceScore !== null &&
            Number(existing.complianceScore.score) === resolvedScore &&
            (existing.complianceScore.notes ?? null) === resolvedNotes &&
            sameActionItems;

          if (isDuplicateDelivery) {
            return {
              ownerUserId: existing.userId,
              meetingTitle: existing.title,
              alreadyUpToDate: true,
            };
          }

          await tx.meeting.update({
            where: { id: dto.meetingId },
            data: {
              status: targetStatus,
              ...(dto.audioUrl ? { audioUrl: dto.audioUrl } : {}),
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

          return {
            ownerUserId: existing.userId,
            meetingTitle: existing.title,
            alreadyUpToDate: false,
          };
        });

      if (alreadyUpToDate) {
        this.logger.log(
          `[AWS Webhook Idempotente] meetingId=${dto.meetingId} já está COMPLETED com os mesmos dados — retornando 200 OK.`,
        );
        return { meetingId: dto.meetingId };
      }

      this.logger.log(
        `[AWS Webhook Salvo com Sucesso] meetingId=${dto.meetingId} | score=${resolvedScore} | itens=${normalizedActionItems.length}`,
      );

      const serializedActionItems = normalizedActionItems.map(
        ({ type, description }) => ({
          type,
          description,
        }),
      );

      this.meetingsGateway.emitMeetingAnalyzed(ownerUserId, {
        meetingId: dto.meetingId,
        status: targetStatus,
        complianceScore: resolvedScore,
        type: dto.type ?? null,
        notes: resolvedNotes,
        actionItems: serializedActionItems,
        ...(dto.audioUrl ? { audioUrl: dto.audioUrl } : {}),
      });

      // Disparo assíncrono e não-bloqueante de Outbound Webhooks (CRM/Slack/Zapier).
      // Só ocorre após commit da transação e nunca em entregas duplicadas (idempotência).
      if (this.webhooksService && targetStatus === MeetingStatus.COMPLETED) {
        void this.webhooksService
          .dispatchForMeeting(ownerUserId, {
            id: dto.meetingId,
            title: meetingTitle,
            status: targetStatus,
            meetingType: dto.type ?? null,
            complianceScore: resolvedScore,
            summary: resolvedNotes,
            actionItems: serializedActionItems,
          })
          .catch((webhookError) => {
            this.logger.warn(
              `Falha não-bloqueante ao disparar webhooks externos para meetingId=${dto.meetingId}: ${
                webhookError instanceof Error
                  ? webhookError.message
                  : String(webhookError)
              }`,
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
}
