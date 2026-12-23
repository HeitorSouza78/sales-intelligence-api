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
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { CaseAccessService } from './case-access.service.js';

const DEFAULT_INTERVAL_MS = 15 * 60 * 1000; // 15 minutos
const RETENTION_BATCH_SIZE = 10;

interface ClaimedRetentionRow {
  id: string;
  organization_id: string;
  user_id: string;
  case_id: string;
  media_retention_policy: MediaRetentionPolicy;
  analyzed_at: Date | null;
  updated_at: Date;
}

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
  async purgeMeetingMedia(
    params: {
      meetingId: string;
      organizationId: string;
      userId: string;
      caseId: string;
      reason: string;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<{ s3ObjectsDeleted: number }> {
    const prefix = `meetings/${params.userId}/${params.meetingId}/`;
    let s3ObjectsDeleted = 0;

    try {
      let continuationToken: string | undefined;
      do {
        const listed = await this.s3.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: prefix,
            ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
          }),
        );
        const keys = (listed.Contents ?? [])
          .map((obj) => obj.Key)
          .filter((k): k is string => typeof k === 'string' && k.length > 0);
        for (let i = 0; i < keys.length; i += 1000) {
          const batch = keys.slice(i, i + 1000);
          await this.s3.send(
            new DeleteObjectsCommand({
              Bucket: this.bucket,
              Delete: {
                Objects: batch.map((Key) => ({ Key })),
                Quiet: true,
              },
            }),
          );
          s3ObjectsDeleted += batch.length;
        }
        continuationToken = listed.IsTruncated
          ? listed.NextContinuationToken
          : undefined;
      } while (continuationToken);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error({
        event: 'MEDIA_RETENTION_PURGE_FAILED',
        organizationId: params.organizationId,
        caseId: params.caseId,
        meetingId: params.meetingId,
        reason,
      });
      throw error;
    }

    // Usa o mesmo TransactionClient quando chamado dentro de $transaction (evita self-deadlock no FOR UPDATE)
    const db = tx ?? this.prisma;
    await db.meeting.update({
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
      // Claim atômico distribuído via FOR UPDATE SKIP LOCKED em lote (LIMIT 10)
      // impedindo que duas réplicas no Render expurguem a mesma audiência simultaneamente.
      const purged = await this.prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<ClaimedRetentionRow[]>(Prisma.sql`
          SELECT
            m.id,
            m."organizationId" AS organization_id,
            m."userId" AS user_id,
            m."caseId" AS case_id,
            lc."mediaRetentionPolicy" AS media_retention_policy,
            m."analyzedAt" AS analyzed_at,
            m."updatedAt" AS updated_at
          FROM meetings m
          INNER JOIN legal_cases lc ON lc.id = m."caseId"
          WHERE m.status = 'COMPLETED'
            AND m."caseId" IS NOT NULL
            AND m."mediaPurgedAt" IS NULL
            AND (
              (lc."mediaRetentionPolicy" = 'IMMEDIATE_AFTER_TRANSCRIPT')
              OR (lc."mediaRetentionPolicy" = 'HOURS_24' AND COALESCE(m."analyzedAt", m."updatedAt") <= NOW() - INTERVAL '24 hours')
              OR (lc."mediaRetentionPolicy" = 'DAYS_7' AND COALESCE(m."analyzedAt", m."updatedAt") <= NOW() - INTERVAL '7 days')
              OR (lc."mediaRetentionPolicy" = 'DAYS_30' AND COALESCE(m."analyzedAt", m."updatedAt") <= NOW() - INTERVAL '30 days')
              OR (lc."mediaRetentionPolicy" = 'DAYS_90' AND COALESCE(m."analyzedAt", m."updatedAt") <= NOW() - INTERVAL '90 days')
            )
          ORDER BY COALESCE(m."analyzedAt", m."updatedAt") ASC
          LIMIT ${RETENTION_BATCH_SIZE}
          FOR UPDATE OF m SKIP LOCKED
        `);

        const nowMs = Date.now();
        let purgedCount = 0;

        for (const row of rows) {
          const policy = row.media_retention_policy;
          const maxAgeMs = RETENTION_MS[policy] ?? RETENTION_MS.DAYS_90;
          const refDate = row.analyzed_at ?? row.updated_at;
          const refMs =
            refDate instanceof Date
              ? refDate.getTime()
              : new Date(refDate).getTime();

          if (nowMs - refMs < maxAgeMs) {
            continue;
          }

          try {
            await this.purgeMeetingMedia(
              {
                meetingId: row.id,
                organizationId: row.organization_id,
                userId: row.user_id,
                caseId: row.case_id,
                reason: policy,
              },
              tx,
            );
            purgedCount += 1;
          } catch {
            // Erro de S3 já logado com event='MEDIA_RETENTION_PURGE_FAILED'; segue o lote sem derrubar o worker.
          }
        }

        return purgedCount;
      });

      return purged;
    } finally {
      this.isRunning = false;
    }
  }
}
