import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CaseAuditAction,
  MediaRetentionPolicy,
  MeetingStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { CaseAccessService } from './case-access.service.js';

const DEFAULT_INTERVAL_MS = 15 * 60 * 1000; // 15 minutos

const RETENTION_MS: Record<MediaRetentionPolicy, number> = {
  IMMEDIATE_AFTER_TRANSCRIPT: 0,
  HOURS_24: 24 * 60 * 60 * 1000,
  DAYS_7: 7 * 24 * 60 * 60 * 1000,
  DAYS_30: 30 * 24 * 60 * 60 * 1000,
  DAYS_90: 90 * 24 * 60 * 60 * 1000,
};

@Injectable()
export class MediaRetentionWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MediaRetentionWorker.name);
  private readonly s3: S3Client;
  private readonly bucket: string;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private isRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly caseAccess: CaseAccessService,
    @Optional() config?: ConfigService,
    @Optional() s3Client?: S3Client,
  ) {
    const awsRegion =
      config?.get<string>('AWS_REGION') ?? process.env.AWS_REGION ?? 'us-east-2';
    this.bucket =
      config?.get<string>('S3_BUCKET_NAME') ??
      process.env.S3_BUCKET_NAME ??
      'dev-bucket';

    const rawInterval = Number(
      config?.get<string>('MEDIA_RETENTION_INTERVAL_MS') ??
        process.env.MEDIA_RETENTION_INTERVAL_MS ??
        DEFAULT_INTERVAL_MS,
    );
    this.intervalMs =
      Number.isFinite(rawInterval) && rawInterval >= 5_000
        ? rawInterval
        : DEFAULT_INTERVAL_MS;

    const accessKeyId =
      config?.get<string>('AWS_ACCESS_KEY_ID') ?? process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey =
      config?.get<string>('AWS_SECRET_ACCESS_KEY') ??
      process.env.AWS_SECRET_ACCESS_KEY;

    this.s3 =
      s3Client ??
      new S3Client({
        region: awsRegion,
        ...(accessKeyId && secretAccessKey
          ? { credentials: { accessKeyId, secretAccessKey } }
          : {}),
      });
  }

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
      return;
    }
    this.timer = setInterval(() => {
      void this.runCycle().catch((err) => {
        this.logger.warn(
          `Falha no ciclo do MediaRetentionWorker: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }, this.intervalMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Apaga vídeo/áudio da audiência no S3 (preservando 100% da transcrição e análise no banco),
   * marca mediaPurgedAt e registra CaseAuditLog(PURGE_MEDIA).
   */
  async purgeMeetingMedia(params: {
    meetingId: string;
    organizationId: string;
    userId: string;
    caseId: string;
    reason: string;
  }): Promise<{ s3ObjectsDeleted: number }> {
    const prefix = `meetings/${params.userId}/${params.meetingId}/`;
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
        `[MediaRetention] Falha ao apagar objetos S3 em ${prefix}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    await this.prisma.meeting.update({
      where: { id: params.meetingId },
      data: {
        mediaPurgedAt: new Date(),
        mediaPurgedReason: params.reason,
      },
    });

    await this.caseAccess.recordAudit({
      organizationId: params.organizationId,
      caseId: params.caseId,
      userId: null,
      action: CaseAuditAction.PURGE_MEDIA,
      resourceType: 'HEARING',
      resourceId: params.meetingId,
      metadata: {
        reason: params.reason,
        s3ObjectsDeleted,
      },
    });

    return { s3ObjectsDeleted };
  }

  async runCycle(): Promise<number> {
    if (this.isRunning) return 0;
    this.isRunning = true;

    try {
      const candidates = await this.prisma.meeting.findMany({
        where: {
          status: MeetingStatus.COMPLETED,
          caseId: { not: null },
          mediaPurgedAt: null,
        },
        select: {
          id: true,
          organizationId: true,
          userId: true,
          caseId: true,
          analyzedAt: true,
          updatedAt: true,
          legalCase: {
            select: { mediaRetentionPolicy: true },
          },
        },
        take: 50,
      });

      const nowMs = Date.now();
      let purged = 0;

      for (const m of candidates) {
        if (!m.caseId || !m.legalCase) continue;
        const policy = m.legalCase.mediaRetentionPolicy;
        const maxAgeMs = RETENTION_MS[policy] ?? RETENTION_MS.DAYS_90;
        const refMs = (m.analyzedAt ?? m.updatedAt).getTime();

        if (nowMs - refMs >= maxAgeMs) {
          await this.purgeMeetingMedia({
            meetingId: m.id,
            organizationId: m.organizationId,
            userId: m.userId,
            caseId: m.caseId,
            reason: policy,
          });
          purged += 1;
        }
      }

      return purged;
    } finally {
      this.isRunning = false;
    }
  }
}
