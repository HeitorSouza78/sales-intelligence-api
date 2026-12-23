import { createHash } from 'node:crypto';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { MediaRetentionPolicy, MediaType, UserRole } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MeetingsGateway } from '../meetings/meetings.gateway';
import { MeetingsService } from '../meetings/meetings.service';
import { CaseAccessService } from './case-access.service';
import { CaseDocumentsService } from './case-documents.service';
import { CaseExportService } from './case-export.service';
import { CasesService } from './cases.service';
import { MediaRetentionWorker } from './media-retention.worker';

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi
    .fn()
    .mockImplementation((_client: unknown, _cmd: unknown, opts?: { expiresIn?: number }) =>
      Promise.resolve(
        `https://s3.mock.local/signed?X-Amz-Expires=${opts?.expiresIn ?? 0}`,
      ),
    ),
}));

describe('Fase 6C — ACL Estrita (Art. 189 CPC), IDOR, Socket.IO, URLs <= 300s, SKIP LOCKED e Certificado de Exclusão', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('ACL Estrita: MANAGER não-membro recebe 403 Forbidden em Segredo de Justiça em todos os pontos (case, pdf, meeting, media-url, export-docx) e listCases filtra por CaseMember', async () => {
    const prisma = {
      legalCase: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'case-secret',
          organizationId: 'org-1',
          createdByUserId: 'u-owner',
          isSecretJustice: true,
          mediaRetentionPolicy: MediaRetentionPolicy.DAYS_30,
          members: [],
        }),
        findMany: vi.fn().mockResolvedValue([]),
      },
      meeting: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'm-secret',
          organizationId: 'org-1',
          userId: 'u-owner',
          caseId: 'case-secret',
          mediaType: MediaType.AUDIO,
          mediaMimeType: 'audio/mpeg',
          mediaS3Key: 'meetings/u-owner/m-secret/audio.mp3',
          audioUrl: null,
          videoUrl: 's3://bucket/meetings/u-owner/m-secret/original.mp4',
          mediaPurgedAt: null,
          user: { id: 'u-owner', name: 'Dono', email: 'dono@org.com' },
          playbook: null,
          prospectAccount: null,
          legalCase: {
            id: 'case-secret',
            title: 'Segredo',
            cnjNumber: null,
            area: 'TRABALHISTA',
            court: 'TRT_15',
            representingSide: 'AUTOR',
            isSecretJustice: true,
            mediaRetentionPolicy: MediaRetentionPolicy.DAYS_30,
          },
          complianceScore: null,
          actionItems: [],
        }),
      },
    };

    const access = new CaseAccessService(prisma as never);
    const nonMemberManager = {
      id: 'u-mgr-outsider',
      role: UserRole.MANAGER,
      organizationId: 'org-1',
    };

    // 1. assertCanReadCase -> 403
    await expect(
      access.assertCanReadCase(nonMemberManager, 'case-secret'),
    ).rejects.toThrow(ForbiddenException);

    // 2. GET /cases/:id/documents/:docId/download-url -> 403
    const docsService = new CaseDocumentsService(
      prisma as never,
      access,
      {} as never,
      {} as never,
    );
    await expect(
      docsService.getDownloadUrl(nonMemberManager, 'case-secret', 'doc-1'),
    ).rejects.toThrow(ForbiddenException);

    // 3. GET /meetings/:id e GET /meetings/:id/media-url -> 403
    const config = {
      getOrThrow: vi.fn().mockImplementation((k: string) =>
        k === 'S3_BUCKET_NAME' ? 'test-bucket' : 'us-east-2',
      ),
      get: vi.fn().mockReturnValue('300'),
    };
    const meetingsService = new MeetingsService(
      prisma as never,
      {} as never,
      config as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      access,
    );
    await expect(
      meetingsService.findOneById('m-secret', nonMemberManager),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      meetingsService.getFreshMediaUrl('m-secret', nonMemberManager),
    ).rejects.toThrow(ForbiddenException);

    // 4. POST /cases/:id/export-docx -> 403
    const exportService = new CaseExportService(prisma as never, access);
    await expect(
      exportService.exportCaseDocx(nonMemberManager, 'case-secret', {
        exportJustification: 'Justificativa valida para teste',
      }),
    ).rejects.toThrow(ForbiddenException);

    // 5. GET /cases (listCases) aplica filtro exigindo isSecretJustice: false OU CaseMember mesmo para MANAGER
    const casesService = new CasesService(prisma as never, access);
    await casesService.listCases(nonMemberManager, {});
    expect(prisma.legalCase.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
          AND: expect.arrayContaining([
            {
              OR: [
                { isSecretJustice: false },
                { members: { some: { userId: 'u-mgr-outsider' } } },
              ],
            },
          ]),
        }),
      }),
    );
  });

  it('IDOR cross-tenant: usuário de outra organização recebe 404 NotFoundException em download-url, media-url e export-docx', async () => {
    const prisma = {
      legalCase: { findFirst: vi.fn().mockResolvedValue(null) },
      meeting: { findFirst: vi.fn().mockResolvedValue(null) },
    };
    const access = new CaseAccessService(prisma as never);
    const otherOrgActor = {
      id: 'u-other-org',
      role: UserRole.MANAGER,
      organizationId: 'org-2',
    };

    const docsService = new CaseDocumentsService(
      prisma as never,
      access,
      {} as never,
      {} as never,
    );
    await expect(
      docsService.getDownloadUrl(otherOrgActor, 'case-org-1', 'doc-1'),
    ).rejects.toThrow(NotFoundException);

    const exportService = new CaseExportService(prisma as never, access);
    await expect(
      exportService.exportCaseDocx(otherOrgActor, 'case-org-1', {
        exportJustification: 'Tentativa cross-tenant',
      }),
    ).rejects.toThrow(NotFoundException);

    const config = {
      getOrThrow: vi.fn().mockImplementation((k: string) =>
        k === 'S3_BUCKET_NAME' ? 'test-bucket' : 'us-east-2',
      ),
      get: vi.fn().mockReturnValue('300'),
    };
    const meetingsService = new MeetingsService(
      prisma as never,
      {} as never,
      config as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      access,
    );
    await expect(
      meetingsService.getFreshMediaUrl('m-org-1', otherOrgActor),
    ).rejects.toThrow(NotFoundException);
  });

  it('Socket.IO (MeetingsGateway): rejeita cliente sem JWT válido e roteia eventos de Segredo de Justiça apenas para user:<memberId> (nunca broadcast para org)', async () => {
    const jwtService = {
      verifyAsync: vi.fn().mockRejectedValue(new Error('invalid signature')),
    };
    const gateway = new MeetingsGateway(jwtService as never);

    // 1. Sem JWT ou JWT inválido -> rejeita
    await expect(
      gateway.authenticate({
        handshake: { auth: {}, headers: {} },
        data: {},
      } as never),
    ).rejects.toThrow('missing token');

    await expect(
      gateway.authenticate({
        handshake: { auth: { token: 'fake.jwt.token' }, headers: {} },
        data: {},
      } as never),
    ).rejects.toThrow('invalid signature');

    // 2. Roteamento de evento de Segredo de Justiça -> apenas user:<memberId>
    const emitMock = vi.fn();
    const toMock = vi.fn().mockReturnValue({ emit: emitMock });
    (gateway as unknown as { server: { to: typeof toMock } }).server = {
      to: toMock,
    };

    gateway.emitCaseAnalysisCompleted(
      'u-owner',
      'org-1',
      {
        caseId: 'case-secret',
        analysisId: 'an-1',
        status: 'COMPLETED',
        anchoredCount: 3,
        discardedUnanchoredCount: 1,
      },
      {
        isSecretJustice: true,
        authorizedMemberUserIds: ['u-owner', 'u-collab'],
      },
    );

    expect(toMock).toHaveBeenCalledWith(['user:u-owner', 'user:u-collab']);
    expect(toMock).not.toHaveBeenCalledWith(
      expect.arrayContaining(['org:org-1:managers']),
    );
    expect(emitMock).toHaveBeenCalledWith(
      'case.analysis_completed',
      expect.objectContaining({ caseId: 'case-secret', status: 'COMPLETED' }),
    );
  });

  it('URLs S3 de leitura: clamp máximo em 300 segundos (5 min) em download-url e media-url mesmo se env exceder 300', async () => {
    const prisma = {
      caseDocument: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'doc-1',
          fileName: 'contestacao.pdf',
          s3Key: 'cases/org-1/case-1/contestacao.pdf',
        }),
      },
      meeting: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'm-1',
          organizationId: 'org-1',
          userId: 'u-1',
          caseId: 'case-1',
          mediaType: MediaType.AUDIO,
          mediaMimeType: 'audio/mpeg',
          mediaS3Key: 'meetings/u-1/m-1/audio.mp3',
          audioUrl: null,
          videoUrl: 's3://test-bucket/meetings/u-1/m-1/original.mp4',
          mediaPurgedAt: null,
        }),
      },
    };
    const access = {
      assertCanReadCase: vi.fn().mockResolvedValue({ legalCase: { id: 'case-1' } }),
      recordAudit: vi.fn().mockResolvedValue(undefined),
    };
    const configWithHighTtl = {
      getOrThrow: vi.fn().mockImplementation((k: string) =>
        k === 'S3_BUCKET_NAME' ? 'test-bucket' : 'us-east-2',
      ),
      get: vi.fn().mockImplementation((k: string) =>
        k === 'S3_READ_URL_EXPIRES_SECONDS' ? '3600' : undefined,
      ),
    };

    const docsService = new CaseDocumentsService(
      prisma as never,
      access as never,
      {} as never,
      {} as never,
      undefined,
      configWithHighTtl as never,
    );
    const pdfRes = await docsService.getDownloadUrl(
      { id: 'u-1', role: UserRole.MANAGER, organizationId: 'org-1' },
      'case-1',
      'doc-1',
    );
    expect(pdfRes.expiresInSeconds).toBeLessThanOrEqual(300);
    expect(pdfRes.downloadUrl).toContain('X-Amz-Expires=300');

    const meetingsService = new MeetingsService(
      prisma as never,
      {} as never,
      configWithHighTtl as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      access as never,
    );
    const mediaRes = await meetingsService.getFreshMediaUrl('m-1', {
      id: 'u-1',
      role: UserRole.MANAGER,
      organizationId: 'org-1',
    });
    expect(mediaRes.expiresInSeconds).toBeLessThanOrEqual(300);
    expect(mediaRes.mediaUrl).toContain('X-Amz-Expires=300');
  });

  it('MediaRetentionWorker: usa FOR UPDATE OF m SKIP LOCKED no claim e segue o lote sem derrubar worker quando S3 falha em um item', async () => {
    const queryRawMock = vi.fn().mockResolvedValue([
      {
        id: 'm-fail-s3',
        organization_id: 'org-1',
        user_id: 'u-1',
        case_id: 'case-1',
        media_retention_policy: MediaRetentionPolicy.IMMEDIATE_AFTER_TRANSCRIPT,
        analyzed_at: new Date('2026-01-01T00:00:00Z'),
        updated_at: new Date('2026-01-01T00:00:00Z'),
      },
      {
        id: 'm-ok-s3',
        organization_id: 'org-1',
        user_id: 'u-1',
        case_id: 'case-1',
        media_retention_policy: MediaRetentionPolicy.IMMEDIATE_AFTER_TRANSCRIPT,
        analyzed_at: new Date('2026-01-01T00:00:00Z'),
        updated_at: new Date('2026-01-01T00:00:00Z'),
      },
    ]);

    const txMeetingUpdate = vi.fn().mockResolvedValue({ id: 'm-ok-s3' });
    const prisma = {
      $transaction: vi.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $queryRaw: queryRawMock,
          meeting: { update: txMeetingUpdate },
        }),
      ),
      meeting: {
        update: txMeetingUpdate,
      },
    };
    const caseAccess = {
      recordAudit: vi.fn().mockResolvedValue(undefined),
    };
    const s3Send = vi
      .fn()
      .mockRejectedValueOnce(new Error('S3 timeout simulated'))
      .mockResolvedValueOnce({
        Contents: [{ Key: 'meetings/u-1/m-ok-s3/audio.mp3' }],
      })
      .mockResolvedValueOnce({ Deleted: [{ Key: 'meetings/u-1/m-ok-s3/audio.mp3' }] });

    const worker = new MediaRetentionWorker(
      prisma as never,
      caseAccess as never,
      undefined,
      { send: s3Send } as never,
    );

    const purgedCount = await worker.runCycle();
    expect(purgedCount).toBe(1); // 1 falhou no S3, 1 concluiu no mesmo lote

    const sqlArg = queryRawMock.mock.calls[0]?.[0] as { strings?: string[] };
    const sqlText = (sqlArg?.strings ?? []).join(' ');
    expect(sqlText).toContain('FOR UPDATE OF m SKIP LOCKED');
    expect(prisma.meeting.update).toHaveBeenCalledTimes(1);
    expect(prisma.meeting.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'm-ok-s3' } }),
    );
  });

  it('CasesService.deleteCase: remove chunks pgvector + objetos S3 e emite deletionCertificate com integrityHashSha256 válido', async () => {
    const txMocks = {
      caseDocumentChunk: { deleteMany: vi.fn().mockResolvedValue({ count: 7 }) },
      meetingTranscriptChunk: {
        deleteMany: vi.fn().mockResolvedValue({ count: 14 }),
      },
      caseAnalysis: { deleteMany: vi.fn().mockResolvedValue({ count: 2 }) },
      meeting: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      legalCase: { delete: vi.fn().mockResolvedValue({ id: 'case-del' }) },
    };

    const prisma = {
      legalCase: {
        findFirst: vi.fn().mockResolvedValue({
          isDemo: false,
          cnjNumber: '0010999-11.2026.5.15.0001',
          isSecretJustice: true,
        }),
      },
      meeting: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'm-1', userId: 'u-1', isDemo: false },
        ]),
      },
      caseDocument: { count: vi.fn().mockResolvedValue(2) },
      caseAnalysis: { count: vi.fn().mockResolvedValue(2) },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          name: 'Dra. Helena',
          email: 'helena@banca.adv.br',
        }),
      },
      $transaction: vi
        .fn()
        .mockImplementation(async (fn: (tx: typeof txMocks) => Promise<unknown>) =>
          fn(txMocks),
        ),
    };

    const access = {
      assertCanManageCase: vi.fn().mockResolvedValue({ legalCase: { id: 'case-del' } }),
      recordAudit: vi.fn().mockResolvedValue(undefined),
    };

    const s3Send = vi
      .fn()
      // PDFs prefix
      .mockResolvedValueOnce({
        Contents: [
          { Key: 'cases/org-1/case-del/doc1.pdf' },
          { Key: 'cases/org-1/case-del/doc2.pdf' },
        ],
      })
      .mockResolvedValueOnce({ Deleted: [{}, {}] })
      // Hearing prefix
      .mockResolvedValueOnce({
        Contents: [{ Key: 'meetings/u-1/m-1/audio.mp3' }],
      })
      .mockResolvedValueOnce({ Deleted: [{}] });

    const service = new CasesService(
      prisma as never,
      access as never,
      undefined,
      { send: s3Send } as never,
    );

    const res = await service.deleteCase(
      { id: 'u-1', role: UserRole.MANAGER, organizationId: 'org-1' },
      'case-del',
    );

    expect(res.deleted).toBe(true);
    expect(txMocks.caseDocumentChunk.deleteMany).toHaveBeenCalled();
    expect(txMocks.meetingTranscriptChunk.deleteMany).toHaveBeenCalled();

    const cert = res.deletionCertificate;
    expect(cert.certificateId).toMatch(/^OIT-DEL-\d{8}-[0-9A-F]{8}$/);
    expect(cert.caseReference.cnjNumber).toBe('0010999-11.2026.5.15.0001');
    expect(cert.caseReference.wasSecretJustice).toBe(true);
    expect(cert.scopeDeleted).toEqual({
      s3ObjectsDeleted: 3,
      documentsDeleted: 2,
      hearingsDeleted: 1,
      vectorChunksDeleted: 21,
      analysesDeleted: 2,
    });

    // Verifica integridade criptográfica SHA-256 sobre o JSON canônico
    const { integrityHashSha256, ...canonical } = cert;
    const expectedHash = createHash('sha256')
      .update(JSON.stringify(canonical))
      .digest('hex');
    expect(integrityHashSha256).toBe(expectedHash);
  });

  it('GET /meetings (findAllForActor): aplica ACL estrita Art. 189 CPC mesmo para MANAGER não-membro e retorna caseId + legalCase nos demais casos', async () => {
    const prisma = {
      meeting: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'm-public-linked',
            title: 'Audiência Una (Demo)',
            status: 'COMPLETED',
            source: 'AUDIO_UPLOAD',
            mediaType: MediaType.AUDIO,
            isDemo: true,
            caseId: 'case-public',
            legalCase: {
              id: 'case-public',
              title: 'Maria Clara × Metalúrgica (Demo)',
              cnjNumber: '0010842-77.2026.5.15.0042',
              isDemo: true,
              isSecretJustice: false,
            },
            prospectAccountId: null,
            prospectAccount: null,
            botStatus: null,
            scheduledAt: null,
            createdAt: new Date('2026-12-22T17:00:00Z'),
            user: { id: 'u-owner', name: 'Advogado', email: 'adv@org.com' },
            complianceScore: null,
            _count: { actionItems: 0 },
          },
          {
            id: 'm-unlinked',
            title: 'Gravação avulsa',
            status: 'COMPLETED',
            source: 'AUDIO_UPLOAD',
            mediaType: MediaType.AUDIO,
            isDemo: false,
            caseId: null,
            legalCase: null,
            prospectAccountId: null,
            prospectAccount: null,
            botStatus: null,
            scheduledAt: null,
            createdAt: new Date('2026-12-22T16:00:00Z'),
            user: { id: 'u-owner', name: 'Advogado', email: 'adv@org.com' },
            complianceScore: null,
            _count: { actionItems: 0 },
          },
        ]),
      },
    };

    const config = {
      getOrThrow: vi.fn().mockImplementation((k: string) =>
        k === 'S3_BUCKET_NAME' ? 'test-bucket' : 'us-east-2',
      ),
      get: vi.fn().mockReturnValue('300'),
    };
    const meetingsService = new MeetingsService(
      prisma as never,
      {} as never,
      config as never,
    );

    const nonMemberManager = {
      id: 'u-mgr-outsider',
      role: UserRole.MANAGER,
      organizationId: 'org-1',
    };

    const page = await meetingsService.findAllForActor(nonMemberManager);

    expect(prisma.meeting.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
          OR: [
            { caseId: null },
            { legalCase: { isSecretJustice: false } },
            {
              legalCase: {
                members: { some: { userId: 'u-mgr-outsider' } },
              },
            },
          ],
        }),
        select: expect.objectContaining({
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
        }),
      }),
    );

    expect(page.items).toHaveLength(2);
    expect(page.items[0].caseId).toBe('case-public');
    expect(page.items[0].legalCase).toEqual({
      id: 'case-public',
      title: 'Maria Clara × Metalúrgica (Demo)',
      cnjNumber: '0010842-77.2026.5.15.0042',
      isDemo: true,
      isSecretJustice: false,
    });
    expect(page.items[1].caseId).toBeNull();
    expect(page.items[1].legalCase).toBeNull();
  });

  it('Auditoria Pós-8B: GET /cases?q=... não sobrescreve ACL Art. 189, PATCH /meetings/:id/case bloqueia desvincular sigilo e VIEWER não pode escrever', async () => {
    const prisma = {
      legalCase: {
        findMany: vi.fn().mockResolvedValue([]),
        findFirst: vi.fn().mockResolvedValue({
          id: 'case-secret',
          organizationId: 'org-1',
          createdByUserId: 'u-owner',
          isSecretJustice: true,
          mediaRetentionPolicy: MediaRetentionPolicy.DAYS_30,
          members: [],
        }),
      },
      meeting: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'm-secret',
          userId: 'u-owner',
          caseId: 'case-secret',
        }),
      },
    };

    const access = new CaseAccessService(prisma as never);
    const nonMemberManager = {
      id: 'u-mgr-outsider',
      role: UserRole.MANAGER,
      organizationId: 'org-1',
    };

    // 1. GET /cases?q=Maria combina ACL e busca em AND (nunca sobrescreve OR do ACL)
    const casesService = new CasesService(prisma as never, access);
    await casesService.listCases(nonMemberManager, { q: 'Maria' });
    expect(prisma.legalCase.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
          AND: expect.arrayContaining([
            {
              OR: [
                { isSecretJustice: false },
                { members: { some: { userId: 'u-mgr-outsider' } } },
              ],
            },
            expect.objectContaining({
              OR: expect.arrayContaining([
                { title: { contains: 'Maria', mode: 'insensitive' } },
              ]),
            }),
          ]),
        }),
      }),
    );

    // 2. PATCH /meetings/:id/case { caseId: null } bloqueia MANAGER não-membro
    const config = {
      getOrThrow: vi.fn().mockImplementation((k: string) =>
        k === 'S3_BUCKET_NAME' ? 'test-bucket' : 'us-east-2',
      ),
      get: vi.fn().mockReturnValue('300'),
    };
    const meetingsService = new MeetingsService(
      prisma as never,
      {} as never,
      config as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      access,
    );
    await expect(
      meetingsService.linkMeetingToCase('m-secret', nonMemberManager, {
        caseId: null,
      }),
    ).rejects.toThrow(ForbiddenException);

    // 3. CaseMemberRole.VIEWER recebe 403 em assertCanWriteCase
    prisma.legalCase.findFirst.mockResolvedValueOnce({
      id: 'case-secret',
      organizationId: 'org-1',
      createdByUserId: 'u-owner',
      isSecretJustice: true,
      mediaRetentionPolicy: MediaRetentionPolicy.DAYS_30,
      members: [{ id: 'mem-1', role: 'VIEWER' }],
    });
    await expect(
      access.assertCanWriteCase(
        { id: 'u-viewer', role: UserRole.SELLER, organizationId: 'org-1' },
        'case-secret',
      ),
    ).rejects.toThrow(ForbiddenException);
  });
});
