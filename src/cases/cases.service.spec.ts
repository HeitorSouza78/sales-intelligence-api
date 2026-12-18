import {
  ForbiddenException,
  GoneException,
  NotFoundException,
} from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionsController } from '../actions/actions.controller';
import { CaseAccessService } from './case-access.service';
import { CaseDocumentsService } from './case-documents.service';
import { CasesService } from './cases.service';
import { MediaRetentionWorker } from './media-retention.worker';

describe('Fase 1 — ACL de Segredo de Justiça, Auditoria, Retenção Efêmera e Segurança', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('CaseAccessService: bloqueia SELLER não-membro em processo com Segredo de Justiça (403) e permite CaseMember ou MANAGER', async () => {
    const prisma = {
      legalCase: {
        findFirst: vi.fn(),
      },
      caseMember: {
        findUnique: vi.fn(),
      },
      caseAuditLog: {
        create: vi.fn().mockResolvedValue({ id: 'audit-1' }),
      },
    };
    const access = new CaseAccessService(prisma as never);

    // 1) Processo de outra organização -> 404
    prisma.legalCase.findFirst.mockResolvedValueOnce(null);
    await expect(
      access.assertCanReadCase(
        { id: 'u-1', role: 'MANAGER', organizationId: 'org-2' },
        'case-1',
      ),
    ).rejects.toThrow(NotFoundException);

    // 2) Processo sigiloso acessado por SELLER não-membro -> 403
    prisma.legalCase.findFirst.mockResolvedValueOnce({
      id: 'case-1',
      organizationId: 'org-1',
      createdByUserId: 'u-owner',
      isSecretJustice: true,
      mediaRetentionPolicy: 'DAYS_90',
      title: 'Sigilo TRT',
      cnjNumber: '0010234-56.2025.5.15.0001',
      members: [],
    });

    await expect(
      access.assertCanReadCase(
        { id: 'u-seller', role: 'SELLER', organizationId: 'org-1' },
        'case-1',
      ),
    ).rejects.toThrow(ForbiddenException);

    // 3) Mesmo processo sigiloso acessado por SELLER membro -> permitido
    prisma.legalCase.findFirst.mockResolvedValueOnce({
      id: 'case-1',
      organizationId: 'org-1',
      createdByUserId: 'u-owner',
      isSecretJustice: true,
      mediaRetentionPolicy: 'DAYS_90',
      title: 'Sigilo TRT',
      cnjNumber: '0010234-56.2025.5.15.0001',
      members: [{ role: 'COLLABORATOR' }],
    });

    const allowedSeller = await access.assertCanReadCase(
      { id: 'u-seller', role: 'SELLER', organizationId: 'org-1' },
      'case-1',
    );
    expect(allowedSeller.legalCase.id).toBe('case-1');

    // 4) Mesmo processo sigiloso acessado por MANAGER da org -> permitido sem ser membro explícito
    prisma.legalCase.findFirst.mockResolvedValueOnce({
      id: 'case-1',
      organizationId: 'org-1',
      createdByUserId: 'u-owner',
      isSecretJustice: true,
      mediaRetentionPolicy: 'DAYS_90',
      title: 'Sigilo TRT',
      cnjNumber: '0010234-56.2025.5.15.0001',
      members: [],
    });

    const allowedManager = await access.assertCanReadCase(
      { id: 'u-mgr', role: 'MANAGER', organizationId: 'org-1' },
      'case-1',
    );
    expect(allowedManager.legalCase.id).toBe('case-1');
  });

  it('CasesService.getCaseById registra auditoria VIEW_CASE com IP e User-Agent', async () => {
    const prisma = {
      legalCase: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'case-1',
          organizationId: 'org-1',
          createdByUserId: 'u-1',
          isSecretJustice: false,
          mediaRetentionPolicy: 'DAYS_90',
          title: 'Reclamatória Trabalhista',
          cnjNumber: '0010234-56.2025.5.15.0001',
          documents: [],
          meetings: [],
          members: [],
        }),
      },
      caseAuditLog: {
        create: vi.fn().mockResolvedValue({ id: 'audit-view' }),
      },
    };
    const access = {
      assertCanReadCase: vi.fn().mockResolvedValue({
        id: 'case-1',
        organizationId: 'org-1',
      }),
      recordAudit: vi.fn().mockResolvedValue(undefined),
    };
    const service = new CasesService(prisma as never, access as never);

    await service.getCaseById(
      { id: 'u-1', role: 'MANAGER', organizationId: 'org-1' },
      'case-1',
      { ipAddress: '127.0.0.1', userAgent: 'Vitest/1.0' },
    );

    expect(access.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        caseId: 'case-1',
        userId: 'u-1',
        action: 'VIEW_CASE',
        resourceType: 'CASE',
        req: { ipAddress: '127.0.0.1', userAgent: 'Vitest/1.0' },
      }),
    );
  });

  it('MediaRetentionWorker.purgeMeetingMedia remove mídia do S3, marca mediaPurgedAt e registra PURGE_MEDIA preservando a transcrição', async () => {
    const prisma = {
      meeting: {
        update: vi.fn().mockResolvedValue({ id: 'm-1' }),
      },
      caseAuditLog: {
        create: vi.fn().mockResolvedValue({ id: 'audit-purge' }),
      },
    };
    const caseAccess = {
      recordAudit: vi.fn().mockResolvedValue(undefined),
    };
    const worker = new MediaRetentionWorker(
      prisma as never,
      caseAccess as never,
    );
    const s3Send = vi
      .fn()
      .mockResolvedValueOnce({
        Contents: [
          { Key: 'meetings/u-1/m-1/original.mp4' },
          { Key: 'meetings/u-1/m-1/audio.mp3' },
        ],
        IsTruncated: false,
      })
      .mockResolvedValueOnce({
        Deleted: [
          { Key: 'meetings/u-1/m-1/original.mp4' },
          { Key: 'meetings/u-1/m-1/audio.mp3' },
        ],
      });
    (
      worker as unknown as {
        s3: { send: typeof s3Send };
        bucket: string;
      }
    ).s3 = { send: s3Send };
    (worker as unknown as { bucket: string }).bucket = 'test-bucket';

    const purged = await worker.purgeMeetingMedia({
      meetingId: 'm-1',
      userId: 'u-1',
      organizationId: 'org-1',
      caseId: 'case-1',
      reason: 'IMMEDIATE_AFTER_TRANSCRIPT',
    });

    expect(purged.s3ObjectsDeleted).toBe(2);
    expect(s3Send).toHaveBeenCalledTimes(2);
    expect(prisma.meeting.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'm-1' },
        data: expect.objectContaining({
          mediaPurgedAt: expect.any(Date),
          mediaPurgedReason: 'IMMEDIATE_AFTER_TRANSCRIPT',
        }),
      }),
    );
    expect(caseAccess.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        caseId: 'case-1',
        action: 'PURGE_MEDIA',
        resourceType: 'HEARING',
        resourceId: 'm-1',
      }),
    );
  });

  it('CaseDocumentsService.searchCaseDocumentChunks filtra estritamente por organizationId e caseId', async () => {
    const prisma = {
      $queryRaw: vi.fn().mockResolvedValue([
        {
          documentId: 'doc-1',
          docType: 'PETICAO_INICIAL',
          title: 'Petição Inicial',
          pageNumber: 3,
          content: 'Horas extras habituais',
          similarity: 0.91,
        },
      ]),
    };
    const semanticMemory = {
      generateEmbedding: vi
        .fn()
        .mockResolvedValue(Array.from({ length: 1024 }, () => 0.01)),
    };
    const service = new CaseDocumentsService(
      prisma as never,
      {} as never,
      {} as never,
      semanticMemory as never,
      {} as never,
    );

    const hits = await service.searchCaseDocumentChunks({
      organizationId: 'org-1',
      caseId: 'case-42',
      queryText: 'horas extras',
      limit: 5,
    });

    expect(hits).toHaveLength(1);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const callArgs = prisma.$queryRaw.mock.calls[0];
    const joinedSql = (callArgs[0] as TemplateStringsArray).join('?');
    expect(joinedSql).toContain('"organizationId"');
    expect(joinedSql).toContain('"caseId"');
    expect(callArgs).toContain('org-1');
    expect(callArgs).toContain('case-42');
  });

  it('ActionsController bloqueia rotas públicas /actions/approve-link/:token com 410 Gone por política de sigilo', () => {
    const controller = new ActionsController({} as never);

    expect(() => controller.getApprovalLinkContext()).toThrow(GoneException);
    expect(() => controller.submitApprovalLink()).toThrow(GoneException);
  });
});
