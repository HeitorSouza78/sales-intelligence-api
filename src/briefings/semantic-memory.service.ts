import { randomUUID } from 'node:crypto';
import {
  BedrockRuntimeClient,
  InvokeModelCommand,
} from '@aws-sdk/client-bedrock-runtime';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service.js';

export interface SemanticHighlight {
  content: string;
  meetingId: string;
  startSeconds: number;
  segmentStartId: string | null;
  distance?: number;
}

interface RawTranscriptSegment {
  segmentId?: string;
  startSeconds?: number;
  speaker?: string;
  text?: string;
}

const DEFAULT_EMBEDDING_MODEL = 'amazon.titan-embed-text-v2:0';
const EMBEDDING_DIMENSIONS = 1024;
const SEGMENTS_PER_CHUNK = 5;

function toVectorLiteral(vec: number[]): string {
  return `[${vec.map((n) => (Number.isFinite(n) ? Number(n.toFixed(6)) : 0)).join(',')}]`;
}

@Injectable()
export class SemanticMemoryService {
  private readonly logger = new Logger(SemanticMemoryService.name);
  private readonly bedrock: BedrockRuntimeClient;
  private readonly embeddingModel: string;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() config?: ConfigService,
    @Optional() bedrockClient?: BedrockRuntimeClient,
  ) {
    const awsRegion =
      config?.get<string>('AWS_REGION') ?? process.env.AWS_REGION ?? 'us-east-2';
    const bedrockRegion =
      config?.get<string>('BEDROCK_REGION') ??
      process.env.BEDROCK_REGION ??
      awsRegion;
    this.embeddingModel =
      config?.get<string>('BEDROCK_EMBEDDING_MODEL') ??
      process.env.BEDROCK_EMBEDDING_MODEL ??
      DEFAULT_EMBEDDING_MODEL;

    const accessKeyId =
      config?.get<string>('AWS_ACCESS_KEY_ID') ?? process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey =
      config?.get<string>('AWS_SECRET_ACCESS_KEY') ??
      process.env.AWS_SECRET_ACCESS_KEY;

    this.bedrock =
      bedrockClient ??
      new BedrockRuntimeClient({
        region: bedrockRegion,
        ...(accessKeyId && secretAccessKey
          ? { credentials: { accessKeyId, secretAccessKey } }
          : {}),
      });
  }

  async generateEmbedding(text: string): Promise<number[] | null> {
    const trimmed = text.trim().slice(0, 6000);
    if (!trimmed) return null;

    try {
      const response = await this.bedrock.send(
        new InvokeModelCommand({
          modelId: this.embeddingModel,
          contentType: 'application/json',
          accept: 'application/json',
          body: JSON.stringify({
            inputText: trimmed,
            dimensions: EMBEDDING_DIMENSIONS,
            normalize: true,
          }),
        }),
      );
      const raw = new TextDecoder().decode(response.body);
      const parsed = JSON.parse(raw) as { embedding?: number[] };
      if (
        Array.isArray(parsed.embedding) &&
        parsed.embedding.length === EMBEDDING_DIMENSIONS
      ) {
        return parsed.embedding;
      }
      return null;
    } catch (error) {
      this.logger.warn(
        `[SemanticMemory] Embedding indisponível (${this.embeddingModel}) — degradação graciosa ativada: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  /**
   * Divide transcriptSegments em chunks coesos (~5 segmentos), gera embeddings
   * via Bedrock Titan v2 (com degradação graciosa para embedding = NULL se falhar)
   * e persiste em meeting_transcript_chunks.
   */
  async indexMeetingTranscript(meetingId: string): Promise<{ indexed: number }> {
    const meeting = await this.prisma.meeting.findUnique({
      where: { id: meetingId },
      select: {
        id: true,
        organizationId: true,
        prospectAccountId: true,
        transcriptSegments: true,
      },
    });

    if (!meeting || !Array.isArray(meeting.transcriptSegments)) {
      return { indexed: 0 };
    }

    const segments = meeting.transcriptSegments as unknown as RawTranscriptSegment[];
    if (segments.length === 0) return { indexed: 0 };

    // Remove chunks antigos da mesma reunião para manter idempotência
    await this.prisma.meetingTranscriptChunk.deleteMany({
      where: { meetingId: meeting.id },
    });

    let indexed = 0;
    for (let i = 0; i < segments.length; i += SEGMENTS_PER_CHUNK) {
      const slice = segments.slice(i, i + SEGMENTS_PER_CHUNK);
      const content = slice
        .map((s) => {
          const spk = s.speaker ? `[${s.speaker}] ` : '';
          return `${spk}${String(s.text ?? '').trim()}`;
        })
        .filter(Boolean)
        .join(' ')
        .trim();

      if (!content) continue;

      const segmentStartId = slice[0]?.segmentId ?? null;
      const segmentEndId = slice[slice.length - 1]?.segmentId ?? null;
      const startSeconds = Math.max(
        0,
        Math.round(Number(slice[0]?.startSeconds ?? 0)),
      );
      const embedding = await this.generateEmbedding(content);
      const id = randomUUID();

      if (embedding) {
        const vecLiteral = toVectorLiteral(embedding);
        await this.prisma.$executeRaw`
          INSERT INTO "meeting_transcript_chunks" (
            "id", "organizationId", "prospectAccountId", "meetingId",
            "segmentStartId", "segmentEndId", "startSeconds", "content", "embedding"
          ) VALUES (
            ${id}::uuid,
            ${meeting.organizationId}::uuid,
            ${meeting.prospectAccountId}::uuid,
            ${meeting.id}::uuid,
            ${segmentStartId},
            ${segmentEndId},
            ${startSeconds},
            ${content},
            ${vecLiteral}::vector
          )
        `;
      } else {
        await this.prisma.meetingTranscriptChunk.create({
          data: {
            id,
            organizationId: meeting.organizationId,
            prospectAccountId: meeting.prospectAccountId,
            meetingId: meeting.id,
            segmentStartId,
            segmentEndId,
            startSeconds,
            content,
          },
        });
      }
      indexed += 1;
    }

    return { indexed };
  }

  /**
   * Busca semântica estritamente isolada por organizationId E prospectAccountId.
   * Nunca retorna chunks de outra conta ou outro tenant.
   */
  async searchAccountMemory(params: {
    organizationId: string;
    prospectAccountId: string;
    queryText: string;
    limit?: number;
  }): Promise<SemanticHighlight[]> {
    const limit = Math.min(10, Math.max(1, params.limit ?? 5));
    const queryEmbedding = await this.generateEmbedding(params.queryText);

    if (queryEmbedding) {
      const vecLiteral = toVectorLiteral(queryEmbedding);
      try {
        const rows = await this.prisma.$queryRaw<
          Array<{
            content: string;
            meetingId: string;
            startSeconds: number;
            segmentStartId: string | null;
            distance: number;
          }>
        >`
          SELECT
            "content",
            "meetingId",
            "startSeconds",
            "segmentStartId",
            ("embedding" <=> ${vecLiteral}::vector) AS "distance"
          FROM "meeting_transcript_chunks"
          WHERE "organizationId" = ${params.organizationId}::uuid
            AND "prospectAccountId" = ${params.prospectAccountId}::uuid
            AND "embedding" IS NOT NULL
          ORDER BY "embedding" <=> ${vecLiteral}::vector ASC
          LIMIT ${limit}
        `;

        if (rows.length > 0) {
          return rows;
        }
      } catch (error) {
        this.logger.warn(
          `[SemanticMemory] Falha na busca vetorial, usando fallback SQL: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    // Fallback determinístico por SQL (sempre filtrado por organizationId + prospectAccountId)
    const fallbackRows = await this.prisma.meetingTranscriptChunk.findMany({
      where: {
        organizationId: params.organizationId,
        prospectAccountId: params.prospectAccountId,
      },
      select: {
        content: true,
        meetingId: true,
        startSeconds: true,
        segmentStartId: true,
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    return fallbackRows;
  }
}
