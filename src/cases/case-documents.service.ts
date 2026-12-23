import { randomUUID } from 'node:crypto';
import {
  BedrockRuntimeClient,
  ConverseCommand,
} from '@aws-sdk/client-bedrock-runtime';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CaseAuditAction,
  CaseDocumentStatus,
  CaseDocumentType,
  Prisma,
  UsageEventType,
} from '@prisma/client';
import type { Request } from 'express';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { UsageLedgerService } from '../billing/usage-ledger.service.js';
import { SemanticMemoryService } from '../briefings/semantic-memory.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CaseAccessService } from './case-access.service.js';
import {
  CasePdfParserService,
  type ExtractedPdfPage,
  isExcerptAnchoredInPage,
} from './case-pdf-parser.service.js';
import {
  MAX_PDF_FILE_SIZE_BYTES,
  type RequestDocumentUploadDto,
} from './dto/cases.dto.js';

export interface StructuredClaimItem {
  id: string;
  topic: string;
  summary: string;
  pageNumber: number;
  excerpt: string;
  anchored: boolean;
}

export interface StructuredClaimsPayload {
  party: 'AUTOR' | 'REU' | 'JUIZO';
  items: StructuredClaimItem[];
}

export interface CaseDocumentChunkHit {
  id: string;
  documentId: string;
  pageNumber: number;
  chunkIndex: number;
  content: string;
  distance?: number;
}

const CLAIM_EXTRACTABLE_TYPES = new Set<CaseDocumentType>([
  CaseDocumentType.PETICAO_INICIAL,
  CaseDocumentType.CONTESTACAO,
  CaseDocumentType.REPLICA,
  CaseDocumentType.DECISAO_SANEAMENTO,
]);

const DEFAULT_BEDROCK_MODEL = 'amazon.nova-lite-v1:0';
const PDF_UPLOAD_URL_TTL_SEC = 15 * 60;
const MAX_READ_PRESIGNED_URL_TTL_SEC = 300; // 5 minutos (máximo permitido para leitura)

function resolveReadUrlTtlSeconds(raw?: string): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return MAX_READ_PRESIGNED_URL_TTL_SEC;
  }
  return Math.min(MAX_READ_PRESIGNED_URL_TTL_SEC, Math.max(30, Math.floor(parsed)));
}

function toVectorLiteral(vec: number[]): string {
  return `[${vec.map((n) => (Number.isFinite(n) ? Number(n.toFixed(6)) : 0)).join(',')}]`;
}

function partyForDocType(docType: CaseDocumentType): 'AUTOR' | 'REU' | 'JUIZO' {
  if (
    docType === CaseDocumentType.PETICAO_INICIAL ||
    docType === CaseDocumentType.REPLICA
  ) {
    return 'AUTOR';
  }
  if (docType === CaseDocumentType.CONTESTACAO) {
    return 'REU';
  }
  return 'JUIZO';
}

@Injectable()
export class CaseDocumentsService {
  private readonly logger = new Logger(CaseDocumentsService.name);
  private readonly s3: S3Client;
  private readonly bedrock: BedrockRuntimeClient;
  private readonly bucket: string;
  private readonly bedrockModel: string;
  private readonly readUrlTtlSec: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly caseAccess: CaseAccessService,
    private readonly pdfParser: CasePdfParserService,
    private readonly semanticMemory: SemanticMemoryService,
    @Optional() private readonly usageLedger?: UsageLedgerService,
    @Optional() config?: ConfigService,
    @Optional() s3Client?: S3Client,
    @Optional() bedrockClient?: BedrockRuntimeClient,
  ) {
    const awsRegion =
      config?.get<string>('AWS_REGION') ?? process.env.AWS_REGION ?? 'us-east-2';
    const bedrockRegion =
      config?.get<string>('BEDROCK_REGION') ??
      process.env.BEDROCK_REGION ??
      awsRegion;
    this.bucket =
      config?.get<string>('S3_BUCKET_NAME') ??
      process.env.S3_BUCKET_NAME ??
      'dev-bucket';
    this.readUrlTtlSec = resolveReadUrlTtlSeconds(
      config?.get<string>('S3_READ_URL_EXPIRES_SECONDS') ??
        process.env.S3_READ_URL_EXPIRES_SECONDS,
    );
    this.bedrockModel =
      config?.get<string>('BEDROCK_MODEL_BASIC') ??
      process.env.BEDROCK_MODEL_BASIC ??
      DEFAULT_BEDROCK_MODEL;

    const accessKeyId =
      config?.get<string>('AWS_ACCESS_KEY_ID') ?? process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey =
      config?.get<string>('AWS_SECRET_ACCESS_KEY') ??
      process.env.AWS_SECRET_ACCESS_KEY;
    const creds =
      accessKeyId && secretAccessKey
        ? { credentials: { accessKeyId, secretAccessKey } }
        : {};

    this.s3 =
      s3Client ??
      new S3Client({
        region: awsRegion,
        requestChecksumCalculation: 'WHEN_REQUIRED',
        ...creds,
      });

    this.bedrock =
      bedrockClient ??
      new BedrockRuntimeClient({
        region: bedrockRegion,
        ...creds,
      });
  }

  async requestUploadUrl(
    actor: AuthenticatedUser,
    caseId: string,
    dto: RequestDocumentUploadDto,
  ) {
    await this.caseAccess.assertCanWriteCase(actor, caseId);

    const mime = (dto.mimeType ?? 'application/pdf').trim().toLowerCase();
    if (mime !== 'application/pdf') {
      throw new BadRequestException(
        'Apenas arquivos PDF (application/pdf) são aceitos como peças processuais.',
      );
    }
    if (
      !Number.isInteger(dto.fileSizeBytes) ||
      dto.fileSizeBytes <= 0 ||
      dto.fileSizeBytes > MAX_PDF_FILE_SIZE_BYTES
    ) {
      throw new BadRequestException(
        'O tamanho do PDF deve estar entre 1 byte e 50 MB.',
      );
    }

    const docId = randomUUID();
    const s3Key = `cases/${actor.organizationId}/${caseId}/documents/${docId}.pdf`;

    const uploadUrl = await getSignedUrl(
      this.s3,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: s3Key,
        ContentType: 'application/pdf',
        ContentLength: dto.fileSizeBytes,
      }),
      { expiresIn: PDF_UPLOAD_URL_TTL_SEC },
    );

    const doc = await this.prisma.caseDocument.create({
      data: {
        id: docId,
        organizationId: actor.organizationId,
        caseId,
        uploadedByUserId: actor.id,
        docType: dto.docType,
        title: dto.title.trim(),
        fileName: dto.fileName.trim(),
        s3Key,
        fileSizeBytes: dto.fileSizeBytes,
        mimeType: 'application/pdf',
        status: CaseDocumentStatus.PENDING_UPLOAD,
      },
    });

    return {
      documentId: doc.id,
      uploadUrl,
      s3Key,
      contentType: 'application/pdf',
      expiresInSeconds: PDF_UPLOAD_URL_TTL_SEC,
      requiredHeaders: { 'Content-Type': 'application/pdf' },
    };
  }

  async confirmUpload(
    actor: AuthenticatedUser,
    caseId: string,
    docId: string,
    req?: Request,
  ) {
    await this.caseAccess.assertCanWriteCase(actor, caseId);

    const doc = await this.prisma.caseDocument.findFirst({
      where: {
        id: docId,
        caseId,
        organizationId: actor.organizationId,
      },
    });
    if (!doc) {
      throw new NotFoundException('Peça processual não encontrada.');
    }

    // Idempotência: se já finalizado, retorna o documento atual
    if (
      doc.status === CaseDocumentStatus.READY ||
      doc.status === CaseDocumentStatus.NEEDS_OCR
    ) {
      return doc;
    }

    await this.prisma.caseDocument.update({
      where: { id: doc.id },
      data: { status: CaseDocumentStatus.EXTRACTING, errorMessage: null },
    });

    let pdfBuffer: Buffer;
    try {
      const obj = await this.s3.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: doc.s3Key,
        }),
      );
      if (!obj.Body) {
        throw new Error('Corpo do objeto S3 vazio.');
      }
      const bytes = await obj.Body.transformToByteArray();
      pdfBuffer = Buffer.from(bytes);
    } catch {
      await this.prisma.caseDocument.update({
        where: { id: doc.id },
        data: {
          status: CaseDocumentStatus.FAILED,
          errorMessage: 'Arquivo PDF não encontrado no S3 após o upload.',
        },
      });
      throw new BadRequestException(
        'Arquivo PDF não encontrado no S3. Conclua o envio antes de confirmar.',
      );
    }

    // Valida magic bytes %PDF-; se falsificado, apaga do S3 e retorna 400
    if (!this.pdfParser.hasPdfMagicBytes(pdfBuffer)) {
      await this.s3
        .send(new DeleteObjectCommand({ Bucket: this.bucket, Key: doc.s3Key }))
        .catch(() => undefined);
      await this.prisma.caseDocument.update({
        where: { id: doc.id },
        data: {
          status: CaseDocumentStatus.FAILED,
          errorMessage: 'Arquivo rejeitado: não possui assinatura %PDF- válida.',
        },
      });
      throw new BadRequestException(
        'Arquivo falsificado ou corrompido: assinatura %PDF- não encontrada.',
      );
    }

    const parsed = await this.pdfParser.parsePdfBuffer(pdfBuffer);

    if (parsed.isScanned) {
      const updated = await this.prisma.caseDocument.update({
        where: { id: doc.id },
        data: {
          status: CaseDocumentStatus.NEEDS_OCR,
          pageCount: parsed.pageCount,
          extractedText: null,
          errorMessage:
            'PDF aparentemente escaneado (sem camada de texto selecionável). OCR necessário.',
        },
      });
      await this.caseAccess.recordAudit({
        organizationId: actor.organizationId,
        caseId,
        userId: actor.id,
        action: CaseAuditAction.UPLOAD_DOCUMENT,
        resourceType: 'DOCUMENT',
        resourceId: doc.id,
        req,
        metadata: {
          docType: doc.docType,
          status: 'NEEDS_OCR',
          pageCount: parsed.pageCount,
        },
      });
      return updated;
    }

    // Indexa chunks por página no pgvector (com degradação graciosa se embedding falhar)
    const chunks = this.pdfParser.chunkPages(parsed.pages, 1000, 150);
    await this.prisma.caseDocumentChunk.deleteMany({
      where: { documentId: doc.id },
    });

    for (const chunk of chunks) {
      const chunkId = randomUUID();
      const embedding = await this.semanticMemory.generateEmbedding(
        chunk.content,
      );
      if (embedding) {
        const vecLiteral = toVectorLiteral(embedding);
        await this.prisma.$executeRaw`
          INSERT INTO "case_document_chunks" (
            "id", "organizationId", "caseId", "documentId",
            "pageNumber", "chunkIndex", "content", "embedding"
          ) VALUES (
            ${chunkId}::uuid,
            ${actor.organizationId}::uuid,
            ${caseId}::uuid,
            ${doc.id}::uuid,
            ${chunk.pageNumber},
            ${chunk.chunkIndex},
            ${chunk.content},
            ${vecLiteral}::vector
          )
        `;
      } else {
        await this.prisma.caseDocumentChunk.create({
          data: {
            id: chunkId,
            organizationId: actor.organizationId,
            caseId,
            documentId: doc.id,
            pageNumber: chunk.pageNumber,
            chunkIndex: chunk.chunkIndex,
            content: chunk.content,
          },
        });
      }
    }

    // Extração opcional de pontos estruturados (structuredClaims) via Bedrock para peças-chave
    let structuredClaims: StructuredClaimsPayload | null = null;
    if (CLAIM_EXTRACTABLE_TYPES.has(doc.docType)) {
      structuredClaims = await this.extractStructuredClaimsSafe({
        organizationId: actor.organizationId,
        docType: doc.docType,
        pages: parsed.pages,
      });
    }

    const updated = await this.prisma.caseDocument.update({
      where: { id: doc.id },
      data: {
        status: CaseDocumentStatus.READY,
        pageCount: parsed.pageCount,
        extractedText: parsed.combinedText,
        ...(structuredClaims
          ? {
              structuredClaims:
                structuredClaims as unknown as Prisma.InputJsonValue,
            }
          : {}),
        errorMessage: null,
      },
    });

    await this.caseAccess.recordAudit({
      organizationId: actor.organizationId,
      caseId,
      userId: actor.id,
      action: CaseAuditAction.UPLOAD_DOCUMENT,
      resourceType: 'DOCUMENT',
      resourceId: doc.id,
      req,
      metadata: {
        docType: doc.docType,
        status: 'READY',
        pageCount: parsed.pageCount,
        chunksCount: chunks.length,
      },
    });

    return updated;
  }

  private async extractStructuredClaimsSafe(params: {
    organizationId: string;
    docType: CaseDocumentType;
    pages: ExtractedPdfPage[];
  }): Promise<StructuredClaimsPayload | null> {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
      return null;
    }

    const pageMap = new Map<number, string>();
    for (const p of params.pages) {
      pageMap.set(p.pageNumber, p.text);
    }

    const excerptInput = params.pages
      .map((p) => `[PÁGINA ${p.pageNumber}]\n${p.text}`)
      .join('\n\n')
      .slice(0, 18_000);

    const party = partyForDocType(params.docType);
    const prompt = [
      'Você é um auditor jurídico brasileiro analisando uma peça processual.',
      `Tipo da peça: ${params.docType} (Polo: ${party}).`,
      'Extraia até 12 alegações, pedidos, fatos controvertidos ou pontos fixados mais relevantes para audiência de instrução.',
      'Regras estritas:',
      '1. Responda EXCLUSIVAMENTE com JSON válido: {"items":[{"topic":"...","summary":"...","pageNumber":1,"excerpt":"trecho literal curto retirado exatamente da página"}]}',
      '2. O campo "excerpt" DEVE ser cópia literal de 8 a 25 palavras da página indicada.',
      '',
      excerptInput,
    ].join('\n');

    try {
      const response = await this.bedrock.send(
        new ConverseCommand({
          modelId: this.bedrockModel,
          messages: [{ role: 'user', content: [{ text: prompt }] }],
          inferenceConfig: { maxTokens: 1500, temperature: 0.2 },
        }),
      );

      if (this.usageLedger) {
        await this.usageLedger
          .recordUsage({
            organizationId: params.organizationId,
            eventType: UsageEventType.CASE_DOCUMENT_EXTRACTION,
            modelId: this.bedrockModel,
            inputTokens: response.usage?.inputTokens ?? 0,
            outputTokens: response.usage?.outputTokens ?? 0,
          })
          .catch(() => undefined);
      }

      const rawText = (response.output?.message?.content ?? [])
        .map((b) => ('text' in b && typeof b.text === 'string' ? b.text : ''))
        .join('')
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

      const start = rawText.indexOf('{');
      const end = rawText.lastIndexOf('}');
      const parsed = JSON.parse(
        start >= 0 && end > start ? rawText.slice(start, end + 1) : rawText,
      ) as {
        items?: Array<{
          topic?: string;
          summary?: string;
          pageNumber?: number;
          excerpt?: string;
        }>;
      };

      const items: StructuredClaimItem[] = (parsed.items ?? [])
        .slice(0, 12)
        .filter((it) => Boolean(it?.topic && it?.summary))
        .map((it, idx) => {
          const pageNumber = Math.max(
            1,
            Math.round(Number(it.pageNumber ?? 1)),
          );
          const excerpt = String(it.excerpt ?? '').trim();
          const pageText = pageMap.get(pageNumber) ?? '';
          const anchored = isExcerptAnchoredInPage(excerpt, pageText);
          return {
            id: `claim-${idx + 1}`,
            topic: String(it.topic).trim().slice(0, 120),
            summary: String(it.summary).trim().slice(0, 400),
            pageNumber,
            excerpt: excerpt.slice(0, 300),
            anchored,
          };
        });

      return { party, items };
    } catch (error) {
      this.logger.warn(
        `[CaseDocuments] Extração estruturada via Bedrock indisponível — mantendo PDF READY sem claims: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  async getDownloadUrl(
    actor: AuthenticatedUser,
    caseId: string,
    docId: string,
    req?: Request,
  ) {
    await this.caseAccess.assertCanReadCase(actor, caseId);

    const doc = await this.prisma.caseDocument.findFirst({
      where: {
        id: docId,
        caseId,
        organizationId: actor.organizationId,
      },
      select: { id: true, fileName: true, s3Key: true },
    });
    if (!doc) {
      throw new NotFoundException('Peça processual não encontrada.');
    }

    const downloadUrl = await getSignedUrl(
      this.s3,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: doc.s3Key,
        ResponseContentDisposition: `inline; filename="${doc.fileName.replace(/"/g, '')}"`,
      }),
      { expiresIn: this.readUrlTtlSec },
    );

    await this.caseAccess.recordAudit({
      organizationId: actor.organizationId,
      caseId,
      userId: actor.id,
      action: CaseAuditAction.DOWNLOAD_DOCUMENT,
      resourceType: 'DOCUMENT',
      resourceId: doc.id,
      req,
      metadata: { fileName: doc.fileName },
    });

    return {
      documentId: doc.id,
      fileName: doc.fileName,
      downloadUrl,
      expiresInSeconds: this.readUrlTtlSec,
    };
  }

  async deleteDocument(
    actor: AuthenticatedUser,
    caseId: string,
    docId: string,
    req?: Request,
  ) {
    await this.caseAccess.assertCanWriteCase(actor, caseId);

    const doc = await this.prisma.caseDocument.findFirst({
      where: {
        id: docId,
        caseId,
        organizationId: actor.organizationId,
      },
      select: { id: true, fileName: true, s3Key: true },
    });
    if (!doc) {
      throw new NotFoundException('Peça processual não encontrada.');
    }

    await this.s3
      .send(new DeleteObjectCommand({ Bucket: this.bucket, Key: doc.s3Key }))
      .catch((err) => {
        this.logger.warn(
          `[CaseDocuments] Falha ao remover PDF no S3 (${doc.s3Key}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });

    await this.prisma.caseDocument.delete({ where: { id: doc.id } });

    await this.caseAccess.recordAudit({
      organizationId: actor.organizationId,
      caseId,
      userId: actor.id,
      action: CaseAuditAction.DELETE_DOCUMENT,
      resourceType: 'DOCUMENT',
      resourceId: doc.id,
      req,
      metadata: { fileName: doc.fileName },
    });

    return { deleted: true, documentId: doc.id };
  }

  /**
   * Busca semântica em chunks de PDFs estritamente isolada por organizationId E caseId.
   */
  async searchCaseDocumentChunks(params: {
    organizationId: string;
    caseId: string;
    queryText: string;
    limit?: number;
  }): Promise<CaseDocumentChunkHit[]> {
    const limit = Math.min(12, Math.max(1, params.limit ?? 6));
    const embedding = await this.semanticMemory.generateEmbedding(
      params.queryText,
    );

    if (embedding) {
      const vecLiteral = toVectorLiteral(embedding);
      try {
        const rows = await this.prisma.$queryRaw<CaseDocumentChunkHit[]>`
          SELECT
            "id",
            "documentId",
            "pageNumber",
            "chunkIndex",
            "content",
            ("embedding" <=> ${vecLiteral}::vector) AS "distance"
          FROM "case_document_chunks"
          WHERE "organizationId" = ${params.organizationId}::uuid
            AND "caseId" = ${params.caseId}::uuid
            AND "embedding" IS NOT NULL
          ORDER BY "embedding" <=> ${vecLiteral}::vector ASC
          LIMIT ${limit}
        `;
        if (rows.length > 0) return rows;
      } catch (error) {
        this.logger.warn(
          `[CaseDocuments] Falha na busca vetorial de PDFs, usando fallback SQL: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    return this.prisma.caseDocumentChunk.findMany({
      where: {
        organizationId: params.organizationId,
        caseId: params.caseId,
      },
      select: {
        id: true,
        documentId: true,
        pageNumber: true,
        chunkIndex: true,
        content: true,
      },
      orderBy: [{ pageNumber: 'asc' }, { chunkIndex: 'asc' }],
      take: limit,
    });
  }
}
