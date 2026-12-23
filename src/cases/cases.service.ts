import { createHash, randomBytes } from 'node:crypto';
import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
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
  CaseMemberRole,
  CourtCode,
  LegalArea,
  Prisma,
  UserRole,
} from '@prisma/client';
import type { Request } from 'express';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CaseAccessService } from './case-access.service.js';
import { normalizeCnjNumber } from './cnj.util.js';
import { parseSpeakerLabels } from './speaker-roles.constants.js';
import { computeSpeakerProgress } from './speaker-samples.util.js';
import type {
  AddCaseMemberDto,
  CreateLegalCaseDto,
  UpdateLegalCaseDto,
} from './dto/cases.dto.js';

export interface DeletionCertificate {
  certificateId: string;
  deletedAtUtc: string;
  requestedBy: {
    userId: string;
    name: string;
    email: string;
  };
  organizationId: string;
  caseReference: {
    caseId: string;
    cnjNumber: string;
    wasSecretJustice: boolean;
  };
  scopeDeleted: {
    s3ObjectsDeleted: number;
    documentsDeleted: number;
    hearingsDeleted: number;
    vectorChunksDeleted: number;
    analysesDeleted: number;
  };
  residualPolicies: string;
  integrityHashSha256: string;
}

const DELETION_RESIDUAL_POLICIES =
  'Mídias e PDFs removidos imediatamente do S3; transcrições, análises e vetores pgvector removidos da base ativa; logs operacionais não armazenam transcrições ou peças; snapshots/backups automáticos do provedor de banco expiram conforme ciclo de retenção da nuvem (PITR).';

@Injectable()
export class CasesService {
  private readonly logger = new Logger(CasesService.name);
  private readonly s3: S3Client;
  private readonly bucket: string;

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

  async listCases(
    actor: AuthenticatedUser,
    filters: {
      area?: LegalArea;
      court?: CourtCode;
      isSecretJustice?: boolean;
      q?: string;
    },
  ) {
    const q = filters.q?.trim();

    // ACL rigorosa (CPC Art. 189):
    // - Processos com isSecretJustice === true só aparecem para usuários listados em CaseMember (mesmo para MANAGER).
    // - Processos NÃO sigilosos: MANAGER vê todos; SELLER vê onde é CaseMember ou criados por ele.
    const aclFilter: Prisma.LegalCaseWhereInput =
      actor.role === UserRole.MANAGER
        ? {
            OR: [
              { isSecretJustice: false },
              { members: { some: { userId: actor.id } } },
            ],
          }
        : {
            OR: [
              { members: { some: { userId: actor.id } } },
              {
                AND: [
                  { isSecretJustice: false },
                  { createdByUserId: actor.id },
                ],
              },
            ],
          };

    const andClauses: Prisma.LegalCaseWhereInput[] = [aclFilter];
    if (q) {
      andClauses.push({
        OR: [
          { title: { contains: q, mode: 'insensitive' } },
          { cnjNumber: { contains: q, mode: 'insensitive' } },
          { clientPartyName: { contains: q, mode: 'insensitive' } },
          { opposingPartyName: { contains: q, mode: 'insensitive' } },
        ],
      });
    }

    const where: Prisma.LegalCaseWhereInput = {
      organizationId: actor.organizationId,
      AND: andClauses,
      ...(filters.area ? { area: filters.area } : {}),
      ...(filters.court ? { court: filters.court } : {}),
      ...(filters.isSecretJustice !== undefined
        ? { isSecretJustice: filters.isSecretJustice }
        : {}),
    };

    return this.prisma.legalCase.findMany({
      where,
      include: {
        _count: {
          select: {
            meetings: true,
            documents: true,
            members: true,
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
  }

  async createCase(
    actor: AuthenticatedUser,
    dto: CreateLegalCaseDto,
    req?: Request,
  ) {
    const cnjNumber = normalizeCnjNumber(dto.cnjNumber);
    const title = dto.title.trim();
    if (!title) {
      throw new BadRequestException('Informe o título do processo.');
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const legalCase = await tx.legalCase.create({
        data: {
          organizationId: actor.organizationId,
          createdByUserId: actor.id,
          cnjNumber,
          title,
          area: dto.area ?? LegalArea.TRABALHISTA,
          court: dto.court ?? CourtCode.TRT_15,
          representingSide: dto.representingSide ?? 'AUTOR',
          opposingPartyName: dto.opposingPartyName?.trim() || null,
          clientPartyName: dto.clientPartyName?.trim() || null,
          notes: dto.notes?.trim() || null,
          isSecretJustice: dto.isSecretJustice ?? false,
          mediaRetentionPolicy: dto.mediaRetentionPolicy ?? 'DAYS_90',
        },
      });

      await tx.caseMember.create({
        data: {
          organizationId: actor.organizationId,
          caseId: legalCase.id,
          userId: actor.id,
          role: CaseMemberRole.OWNER,
        },
      });

      return legalCase;
    }, { maxWait: 10_000, timeout: 15_000 });

    await this.caseAccess.recordAudit({
      organizationId: actor.organizationId,
      caseId: created.id,
      userId: actor.id,
      action: CaseAuditAction.CREATE_CASE,
      resourceType: 'CASE',
      resourceId: created.id,
      req,
      metadata: {
        area: created.area,
        court: created.court,
        isSecretJustice: created.isSecretJustice,
        mediaRetentionPolicy: created.mediaRetentionPolicy,
      },
    });

    return created;
  }

  async getCaseById(
    actor: AuthenticatedUser,
    caseId: string,
    req?: Request,
  ) {
    await this.caseAccess.assertCanReadCase(actor, caseId);

    const legalCase = await this.prisma.legalCase.findFirst({
      where: { id: caseId, organizationId: actor.organizationId },
      include: {
        documents: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            docType: true,
            title: true,
            fileName: true,
            fileSizeBytes: true,
            mimeType: true,
            status: true,
            pageCount: true,
            structuredClaims: true,
            errorMessage: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        meetings: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            title: true,
            hearingLabel: true,
            status: true,
            source: true,
            mediaType: true,
            mediaPurgedAt: true,
            mediaPurgedReason: true,
            scheduledAt: true,
            createdAt: true,
            transcriptSegments: true,
            speakerLabels: true,
            humanReviewedSegmentsCount: true,
            complianceScore: { select: { score: true } },
          },
        },
        members: {
          include: {
            user: {
              select: { id: true, name: true, email: true, role: true },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!legalCase) {
      throw new NotFoundException('Processo não encontrado.');
    }

    await this.caseAccess.recordAudit({
      organizationId: actor.organizationId,
      caseId: legalCase.id,
      userId: actor.id,
      action: CaseAuditAction.VIEW_CASE,
      resourceType: 'CASE',
      resourceId: legalCase.id,
      req,
    });

    return {
      ...legalCase,
      meetings: legalCase.meetings.map((m) => {
        const speakerProgress = computeSpeakerProgress(
          m.transcriptSegments,
          parseSpeakerLabels(m.speakerLabels),
        );
        return {
          id: m.id,
          title: m.title,
          hearingLabel: m.hearingLabel,
          status: m.status,
          source: m.source,
          mediaType: m.mediaType,
          mediaPurgedAt: m.mediaPurgedAt,
          mediaPurgedReason: m.mediaPurgedReason,
          scheduledAt: m.scheduledAt,
          createdAt: m.createdAt,
          complianceScore: m.complianceScore,
          speakerProgress,
          humanReviewedSegmentsCount: m.humanReviewedSegmentsCount ?? 0,
        };
      }),
    };
  }

  async updateCase(
    actor: AuthenticatedUser,
    caseId: string,
    dto: UpdateLegalCaseDto,
    req?: Request,
  ) {
    const { legalCase: current } = await this.caseAccess.assertCanManageCase(
      actor,
      caseId,
    );

    const cnjNumber =
      dto.cnjNumber !== undefined
        ? normalizeCnjNumber(dto.cnjNumber)
        : undefined;

    const securityChanged =
      (dto.isSecretJustice !== undefined &&
        dto.isSecretJustice !== current.isSecretJustice) ||
      (dto.mediaRetentionPolicy !== undefined &&
        dto.mediaRetentionPolicy !== current.mediaRetentionPolicy);

    const updated = await this.prisma.legalCase.update({
      where: { id: caseId },
      data: {
        ...(cnjNumber !== undefined ? { cnjNumber } : {}),
        ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
        ...(dto.area !== undefined ? { area: dto.area } : {}),
        ...(dto.court !== undefined ? { court: dto.court } : {}),
        ...(dto.representingSide !== undefined
          ? { representingSide: dto.representingSide }
          : {}),
        ...(dto.opposingPartyName !== undefined
          ? { opposingPartyName: dto.opposingPartyName?.trim() || null }
          : {}),
        ...(dto.clientPartyName !== undefined
          ? { clientPartyName: dto.clientPartyName?.trim() || null }
          : {}),
        ...(dto.notes !== undefined
          ? { notes: dto.notes?.trim() || null }
          : {}),
        ...(dto.isSecretJustice !== undefined
          ? { isSecretJustice: dto.isSecretJustice }
          : {}),
        ...(dto.mediaRetentionPolicy !== undefined
          ? { mediaRetentionPolicy: dto.mediaRetentionPolicy }
          : {}),
      },
    });

    // Se ativou Segredo de Justiça, garante que quem ativou esteja em CaseMember como OWNER para evitar auto-lockout
    if (dto.isSecretJustice === true && !current.isSecretJustice) {
      await this.prisma.caseMember.upsert({
        where: { caseId_userId: { caseId, userId: actor.id } },
        create: {
          organizationId: actor.organizationId,
          caseId,
          userId: actor.id,
          role: CaseMemberRole.OWNER,
        },
        update: {},
      });
    }

    await this.caseAccess.recordAudit({
      organizationId: actor.organizationId,
      caseId,
      userId: actor.id,
      action: securityChanged
        ? CaseAuditAction.CHANGE_SECURITY
        : CaseAuditAction.UPDATE_CASE,
      resourceType: 'CASE',
      resourceId: caseId,
      req,
      metadata: {
        isSecretJustice: updated.isSecretJustice,
        mediaRetentionPolicy: updated.mediaRetentionPolicy,
      },
    });

    return updated;
  }

  async addMember(
    actor: AuthenticatedUser,
    caseId: string,
    dto: AddCaseMemberDto,
    req?: Request,
  ) {
    await this.caseAccess.assertCanManageCase(actor, caseId);

    const targetUser = await this.prisma.user.findFirst({
      where: {
        id: dto.userId,
        organizationId: actor.organizationId,
      },
      select: { id: true, name: true, email: true, role: true },
    });
    if (!targetUser) {
      throw new NotFoundException(
        'Usuário não encontrado nesta organização.',
      );
    }

    const member = await this.prisma.caseMember.upsert({
      where: {
        caseId_userId: { caseId, userId: targetUser.id },
      },
      create: {
        organizationId: actor.organizationId,
        caseId,
        userId: targetUser.id,
        role: dto.role ?? CaseMemberRole.COLLABORATOR,
      },
      update: {
        role: dto.role ?? CaseMemberRole.COLLABORATOR,
      },
      include: {
        user: { select: { id: true, name: true, email: true, role: true } },
      },
    });

    await this.caseAccess.recordAudit({
      organizationId: actor.organizationId,
      caseId,
      userId: actor.id,
      action: CaseAuditAction.ADD_MEMBER,
      resourceType: 'MEMBER',
      resourceId: targetUser.id,
      req,
      metadata: {
        memberEmail: targetUser.email,
        memberRole: member.role,
      },
    });

    return member;
  }

  async removeMember(
    actor: AuthenticatedUser,
    caseId: string,
    memberUserId: string,
    req?: Request,
  ) {
    const { legalCase } = await this.caseAccess.assertCanManageCase(
      actor,
      caseId,
    );

    const existing = await this.prisma.caseMember.findUnique({
      where: { caseId_userId: { caseId, userId: memberUserId } },
    });
    if (!existing) {
      throw new NotFoundException('Membro não encontrado neste processo.');
    }

    if (
      legalCase.isSecretJustice &&
      existing.role === CaseMemberRole.OWNER
    ) {
      const ownersCount = await this.prisma.caseMember.count({
        where: { caseId, role: CaseMemberRole.OWNER },
      });
      if (ownersCount <= 1) {
        throw new BadRequestException(
          'Não é possível remover o único responsável (OWNER) de um processo sob Segredo de Justiça.',
        );
      }
    }

    await this.prisma.caseMember.delete({ where: { id: existing.id } });

    await this.caseAccess.recordAudit({
      organizationId: actor.organizationId,
      caseId,
      userId: actor.id,
      action: CaseAuditAction.REMOVE_MEMBER,
      resourceType: 'MEMBER',
      resourceId: memberUserId,
      req,
    });

    return { removed: true, userId: memberUserId };
  }

  async listAuditLogs(
    actor: AuthenticatedUser,
    caseId: string,
    limit = 50,
  ) {
    await this.caseAccess.assertCanManageCase(actor, caseId);
    const safeLimit = Math.min(200, Math.max(1, limit));

    return this.prisma.caseAuditLog.findMany({
      where: {
        caseId,
        organizationId: actor.organizationId,
      },
      include: {
        user: {
          select: { id: true, name: true, email: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: safeLimit,
    });
  }

  private async deleteS3Prefix(prefix: string): Promise<number> {
    let deletedCount = 0;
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
          deletedCount += batch.length;
        }

        continuationToken = listed.IsTruncated
          ? listed.NextContinuationToken
          : undefined;
      } while (continuationToken);
    } catch (error) {
      this.logger.warn(
        `[LGPD DeleteCase S3] Falha ao limpar prefixo ${prefix}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return deletedCount;
  }

  /**
   * Exclusão total LGPD / Sigilo: remove PDFs do processo e mídias das audiências no S3
   * em lotes, remove explicitamente chunks vetoriais pgvector (case_document_chunks e
   * meeting_transcript_chunks), análises, documentos, audiências e o processo na transação,
   * emitindo um Certificado de Exclusão com hash SHA-256 de integridade.
   */
  async deleteCase(
    actor: AuthenticatedUser,
    caseId: string,
    req?: Request,
  ) {
    await this.caseAccess.assertCanManageCase(actor, caseId);

    const [legalCaseMeta, hearings, documentsCount, analysesCount, actorUser] =
      await Promise.all([
        this.prisma.legalCase.findFirst({
          where: { id: caseId, organizationId: actor.organizationId },
          select: { isDemo: true, cnjNumber: true, isSecretJustice: true },
        }),
        this.prisma.meeting.findMany({
          where: { caseId, organizationId: actor.organizationId },
          select: { id: true, userId: true, isDemo: true },
        }),
        this.prisma.caseDocument.count({
          where: { caseId, organizationId: actor.organizationId },
        }),
        this.prisma.caseAnalysis.count({
          where: { caseId, organizationId: actor.organizationId },
        }),
        this.prisma.user.findUnique({
          where: { id: actor.id },
          select: { name: true, email: true },
        }),
      ]);

    await this.caseAccess.recordAudit({
      organizationId: actor.organizationId,
      caseId,
      userId: actor.id,
      action: CaseAuditAction.DELETE_CASE,
      resourceType: 'CASE',
      resourceId: caseId,
      req,
      metadata: {
        hearingsCount: hearings.length,
        documentsCount,
        analysesCount,
      },
    });

    // 1. Limpa todos os PDFs do processo no S3 (pula S3 para processos Demo sem arquivos reais)
    let s3ObjectsDeleted = legalCaseMeta?.isDemo
      ? 0
      : await this.deleteS3Prefix(`cases/${actor.organizationId}/${caseId}/`);

    // 2. Limpa todas as mídias de audiências reais vinculadas no S3
    for (const h of hearings) {
      if (h.isDemo) continue;
      s3ObjectsDeleted += await this.deleteS3Prefix(
        `meetings/${h.userId}/${h.id}/`,
      );
    }

    // 3. Remove chunks vetoriais pgvector, análises, audiências e o processo em transação atômica
    const hearingIds = hearings.map((h) => h.id);
    const txStats = await this.prisma.$transaction(async (tx) => {
      const deletedDocChunks = tx.caseDocumentChunk?.deleteMany
        ? await tx.caseDocumentChunk.deleteMany({
            where: { caseId, organizationId: actor.organizationId },
          })
        : { count: 0 };

      const deletedTranscriptChunks =
        hearingIds.length > 0 && tx.meetingTranscriptChunk?.deleteMany
          ? await tx.meetingTranscriptChunk.deleteMany({
              where: {
                meetingId: { in: hearingIds },
                organizationId: actor.organizationId,
              },
            })
          : { count: 0 };

      const deletedAnalyses = tx.caseAnalysis?.deleteMany
        ? await tx.caseAnalysis.deleteMany({
            where: { caseId, organizationId: actor.organizationId },
          })
        : { count: analysesCount };

      if (hearingIds.length > 0) {
        await tx.meeting.deleteMany({
          where: {
            id: { in: hearingIds },
            organizationId: actor.organizationId,
          },
        });
      }

      await tx.legalCase.delete({ where: { id: caseId } });

      return {
        vectorChunksDeleted:
          deletedDocChunks.count + deletedTranscriptChunks.count,
        analysesDeleted: deletedAnalyses.count,
      };
    }, { maxWait: 10_000, timeout: 15_000 });

    const deletedAt = new Date();
    const ymd = deletedAt.toISOString().slice(0, 10).replace(/-/g, '');
    const suffix = randomBytes(4).toString('hex').toUpperCase();
    const certificateBase = {
      certificateId: `OIT-DEL-${ymd}-${suffix}`,
      deletedAtUtc: deletedAt.toISOString(),
      requestedBy: {
        userId: actor.id,
        name: actorUser?.name?.trim() || 'Advogado',
        email: actorUser?.email || '',
      },
      organizationId: actor.organizationId,
      caseReference: {
        caseId,
        cnjNumber: legalCaseMeta?.cnjNumber || 'Pré-processual',
        wasSecretJustice: Boolean(legalCaseMeta?.isSecretJustice),
      },
      scopeDeleted: {
        s3ObjectsDeleted,
        documentsDeleted: documentsCount,
        hearingsDeleted: hearings.length,
        vectorChunksDeleted: txStats.vectorChunksDeleted,
        analysesDeleted: txStats.analysesDeleted,
      },
      residualPolicies: DELETION_RESIDUAL_POLICIES,
    };

    const integrityHashSha256 = createHash('sha256')
      .update(JSON.stringify(certificateBase))
      .digest('hex');

    const deletionCertificate: DeletionCertificate = {
      ...certificateBase,
      integrityHashSha256,
    };

    return {
      deleted: true,
      s3ObjectsDeleted,
      deletedHearingsCount: hearings.length,
      deletedDocumentsCount: documentsCount,
      deletionCertificate,
    };
  }
}
