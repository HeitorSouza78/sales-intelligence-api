import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { MeetingStatus, UserRole } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { TrialDemoSeederService } from '../auth/trial-demo-seeder.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  AccountsService,
  extractCorporateDomain,
} from './accounts.service.js';
import { BriefingsService } from './briefings.service.js';
import { SemanticMemoryService } from './semantic-memory.service.js';

const MANAGER_A: AuthenticatedUser = {
  id: '00000000-0000-4000-8000-000000000001',
  role: UserRole.MANAGER,
  organizationId: 'org-a',
};

describe('AccountsService, SemanticMemoryService, BriefingsService & TrialDemoSeeder (Fase 17)', () => {
  it('bloqueia agrupamento por domínios públicos (gmail.com) e agrupa por domínio corporativo (acme.com.br)', async () => {
    expect(extractCorporateDomain('joao@gmail.com')).toBeNull();
    expect(extractCorporateDomain('maria@outlook.com')).toBeNull();
    expect(extractCorporateDomain('carlos@uol.com.br')).toBeNull();
    expect(extractCorporateDomain('ana@acme.com.br')).toBe('acme.com.br');

    const findFirstMock = vi
      .fn()
      // 1ª chamada (gmail.com): busca por primaryContactEmail exato -> null
      .mockResolvedValueOnce(null)
      // 2ª chamada (acme.com.br): busca por domain corporativo -> encontra conta existente
      .mockResolvedValueOnce({
        id: 'acc-acme',
        organizationId: 'org-a',
        name: 'Acme Brasil',
        domain: 'acme.com.br',
      });
    const createMock = vi.fn().mockResolvedValue({
      id: 'acc-gmail-1',
      organizationId: 'org-a',
      name: 'João',
      domain: null,
      primaryContactEmail: 'joao@gmail.com',
    });

    const prismaMock = {
      prospectAccount: {
        findFirst: findFirstMock,
        create: createMock,
      },
    } as unknown as PrismaService;

    const service = new AccountsService(prismaMock);

    const gmailAcc = await service.resolveOrCreateAccount('org-a', {
      name: 'João',
      email: 'joao@gmail.com',
    });
    expect(gmailAcc.domain).toBeNull();
    // Garante que NÃO buscou por domain='gmail.com'
    expect(findFirstMock.mock.calls[0][0]).toEqual({
      where: { organizationId: 'org-a', primaryContactEmail: 'joao@gmail.com' },
    });

    const corpAcc = await service.resolveOrCreateAccount('org-a', {
      email: 'ana@acme.com.br',
    });
    expect(corpAcc.id).toBe('acc-acme');
    expect(findFirstMock.mock.calls[1][0]).toEqual({
      where: { organizationId: 'org-a', domain: 'acme.com.br' },
    });
  });

  it('SemanticMemoryService degrada graciosamente quando embedding falha e filtra estritamente por orgId + prospectAccountId', async () => {
    const bedrockFail = {
      send: vi.fn().mockRejectedValue(new Error('AccessDeniedException')),
    } as unknown as BedrockRuntimeClient;

    const deleteManyMock = vi.fn().mockResolvedValue({ count: 0 });
    const createChunkMock = vi.fn().mockResolvedValue({});
    const findManyChunkMock = vi.fn().mockResolvedValue([
      {
        content: '[Speaker 1] Precisamos de integração com Pipedrive.',
        meetingId: 'm-1',
        startSeconds: 20,
        segmentStartId: 'S001',
      },
    ]);

    const prismaMock = {
      meeting: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'm-1',
          organizationId: 'org-a',
          prospectAccountId: 'acc-1',
          transcriptSegments: [
            {
              segmentId: 'S001',
              startSeconds: 20,
              speaker: 'Speaker 1',
              text: 'Precisamos de integração com Pipedrive.',
            },
          ],
        }),
      },
      meetingTranscriptChunk: {
        deleteMany: deleteManyMock,
        create: createChunkMock,
        findMany: findManyChunkMock,
      },
    } as unknown as PrismaService;

    const memory = new SemanticMemoryService(prismaMock, undefined, bedrockFail);
    const indexed = await memory.indexMeetingTranscript('m-1');
    expect(indexed.indexed).toBe(1);
    expect(createChunkMock).toHaveBeenCalledTimes(1);

    const hits = await memory.searchAccountMemory({
      organizationId: 'org-a',
      prospectAccountId: 'acc-1',
      queryText: 'Pipedrive',
      limit: 3,
    });
    expect(hits).toHaveLength(1);
    expect(findManyChunkMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org-a', prospectAccountId: 'acc-1' },
      }),
    );
  });

  it('BriefingsService consolida apenas promessas verified=true e garante idempotência por calendarEventId', async () => {
    const createBriefingMock = vi.fn().mockImplementation(({ data }) => ({
      id: 'br-1',
      ...data,
    }));
    const findUniqueBriefingMock = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'br-1', calendarEventId: 'cal-evt-99' });

    const prismaMock = {
      preCallBriefing: {
        findUnique: findUniqueBriefingMock,
        create: createBriefingMock,
      },
      prospectAccount: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'acc-1',
          organizationId: 'org-a',
          name: 'TechNova Logística',
          domain: 'technova.com.br',
        }),
      },
      meeting: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'm-1',
            status: MeetingStatus.COMPLETED,
            scheduledAt: new Date('2026-12-10T10:00:00Z'),
            complianceScore: { score: 88, notes: 'Resumo' },
            handoffAudit: {
              promises: [
                {
                  promise: 'Go-live em 10 dias úteis',
                  verified: true,
                  verbatimQuote: 'garanto go-live em 10 dias uteis',
                  timestampSeconds: 105,
                },
                {
                  promise: 'Promessa não verificada deve ser ignorada',
                  verified: false,
                },
              ],
            },
            objections: [
              {
                objection: 'Orçamento trimestral apertado',
                severity: 'HIGH',
              },
            ],
            proposedActions: [],
          },
        ]),
      },
    } as unknown as PrismaService;

    const memoryMock = {
      searchAccountMemory: vi.fn().mockResolvedValue([
        {
          content: '[Speaker 1] Usamos Pipedrive hoje.',
          meetingId: 'm-1',
          startSeconds: 15,
          segmentStartId: 'S002',
        },
      ]),
    } as unknown as SemanticMemoryService;

    const service = new BriefingsService(prismaMock, memoryMock);

    const first = await service.generateBriefing(MANAGER_A, {
      prospectAccountId: 'acc-1',
      calendarEventId: 'cal-evt-99',
    });
    const summary = first.summary as {
      verifiedPromises: Array<{ text: string }>;
      openObjections: Array<{ text: string }>;
    };
    expect(summary.verifiedPromises).toHaveLength(1);
    expect(summary.verifiedPromises[0].text).toBe('Go-live em 10 dias úteis');
    expect(summary.openObjections).toHaveLength(1);

    // 2ª chamada com o mesmo calendarEventId retorna existente sem duplicar
    const second = await service.generateBriefing(MANAGER_A, {
      prospectAccountId: 'acc-1',
      calendarEventId: 'cal-evt-99',
    });
    expect(second.id).toBe('br-1');
    expect(createBriefingMock).toHaveBeenCalledTimes(1);
  });

  it('TrialDemoSeederService é idempotente quando já existe reunião demo na organização', async () => {
    const prismaMock = {
      meeting: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'demo-m-1',
          prospectAccountId: 'demo-acc-1',
        }),
      },
    } as unknown as PrismaService;

    const seeder = new TrialDemoSeederService(prismaMock);
    const res = await seeder.seedDemoForOrganization({
      organizationId: 'org-a',
      userId: MANAGER_A.id,
    });
    expect(res).toEqual({
      alreadyExisted: true,
      meetingId: 'demo-m-1',
      prospectAccountId: 'demo-acc-1',
    });
  });
});
