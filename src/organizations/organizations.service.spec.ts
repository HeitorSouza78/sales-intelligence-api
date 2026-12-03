import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Plan, UserRole } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { hashInviteToken } from '../auth/auth.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { OrganizationsService } from './organizations.service.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MANAGER_1 = '11111111-1111-4111-8111-111111111111';
const SELLER_1 = '22222222-2222-4222-8222-222222222222';
const INVITE_ID = '33333333-3333-4333-8333-333333333333';

function makePrismaMock() {
  const orgFindUnique = vi.fn();
  const orgUpdate = vi.fn();
  const userFindFirst = vi.fn();
  const userFindMany = vi.fn();
  const userCount = vi.fn();
  const userUpdate = vi.fn();
  const userDelete = vi.fn();
  const inviteCreate = vi.fn();
  const inviteFindMany = vi.fn();
  const inviteFindUnique = vi.fn();
  const inviteDeleteMany = vi.fn();

  const prisma = {
    organization: {
      findUnique: orgFindUnique,
      update: orgUpdate,
    },
    user: {
      findFirst: userFindFirst,
      findMany: userFindMany,
      count: userCount,
      update: userUpdate,
      delete: userDelete,
    },
    organizationInvite: {
      create: inviteCreate,
      findMany: inviteFindMany,
      findUnique: inviteFindUnique,
      deleteMany: inviteDeleteMany,
    },
  } as unknown as PrismaService;

  return {
    prisma,
    orgFindUnique,
    orgUpdate,
    userFindFirst,
    userFindMany,
    userCount,
    userUpdate,
    userDelete,
    inviteCreate,
    inviteFindMany,
    inviteFindUnique,
    inviteDeleteMany,
  };
}

describe('OrganizationsService (Team, Invites & Guardrails)', () => {
  it('createInvite gera token aleatório, salva apenas SHA-256 tokenHash e retorna inviteUrl', async () => {
    const { prisma, userFindFirst, inviteCreate } = makePrismaMock();
    userFindFirst.mockResolvedValueOnce(null);
    inviteCreate.mockImplementation(
      async (args: {
        data: { email: string; role: UserRole; expiresAt: Date };
      }) => ({
        id: INVITE_ID,
        email: args.data.email,
        role: args.data.role,
        expiresAt: args.data.expiresAt,
      }),
    );

    const service = new OrganizationsService(prisma);
    const created = await service.createInvite(ORG_A, MANAGER_1, {
      email: 'novo@empresa.com',
      role: UserRole.SELLER,
    });

    expect(created.inviteToken).toMatch(/^[0-9a-f]{64}$/);
    expect(created.inviteUrl).toContain(`/register?invite=${created.inviteToken}`);

    const savedArg = inviteCreate.mock.calls[0]?.[0] as {
      data: { tokenHash: string };
    };
    expect(savedArg.data.tokenHash).toBe(hashInviteToken(created.inviteToken));
    expect(savedArg.data.tokenHash).not.toBe(created.inviteToken);
  });

  it('createInvite rejeita com 409 se o e-mail já é membro da organização', async () => {
    const { prisma, userFindFirst } = makePrismaMock();
    userFindFirst.mockResolvedValueOnce({ id: SELLER_1 });

    const service = new OrganizationsService(prisma);
    await expect(
      service.createInvite(ORG_A, MANAGER_1, {
        email: 'jaexiste@empresa.com',
        role: UserRole.SELLER,
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('previewInvite retorna dados públicos para convite válido e 404 para expirado ou já aceito', async () => {
    const { prisma, inviteFindUnique } = makePrismaMock();
    const service = new OrganizationsService(prisma);

    inviteFindUnique.mockResolvedValueOnce({
      email: 'convidado@empresa.com',
      role: UserRole.SELLER,
      expiresAt: new Date(Date.now() + 86400000),
      acceptedAt: null,
      organization: { name: 'Acme Sales' },
    });

    const preview = await service.previewInvite('a'.repeat(32));
    expect(preview).toMatchObject({
      organizationName: 'Acme Sales',
      email: 'convidado@empresa.com',
      role: UserRole.SELLER,
    });

    // Expirado
    inviteFindUnique.mockResolvedValueOnce({
      email: 'convidado@empresa.com',
      role: UserRole.SELLER,
      expiresAt: new Date(Date.now() - 1000),
      acceptedAt: null,
      organization: { name: 'Acme Sales' },
    });
    await expect(service.previewInvite('b'.repeat(32))).rejects.toThrow(
      NotFoundException,
    );

    // Já aceito
    inviteFindUnique.mockResolvedValueOnce({
      email: 'convidado@empresa.com',
      role: UserRole.SELLER,
      expiresAt: new Date(Date.now() + 86400000),
      acceptedAt: new Date(),
      organization: { name: 'Acme Sales' },
    });
    await expect(service.previewInvite('c'.repeat(32))).rejects.toThrow(
      NotFoundException,
    );
  });

  it('bloqueia rebaixamento ou remoção do último MANAGER e bloqueia auto-remoção', async () => {
    const { prisma, userFindFirst, userCount, userUpdate, userDelete } =
      makePrismaMock();
    const service = new OrganizationsService(prisma);

    // Rebaixar último MANAGER -> BadRequestException
    userFindFirst.mockResolvedValueOnce({
      id: MANAGER_1,
      role: UserRole.MANAGER,
    });
    userCount.mockResolvedValueOnce(1);
    await expect(
      service.updateMemberRole(ORG_A, MANAGER_1, { role: UserRole.SELLER }),
    ).rejects.toThrow(BadRequestException);
    expect(userUpdate).not.toHaveBeenCalled();

    // Auto-remoção -> BadRequestException
    await expect(
      service.removeMember(ORG_A, MANAGER_1, MANAGER_1),
    ).rejects.toThrow(BadRequestException);
    expect(userDelete).not.toHaveBeenCalled();

    // Remover último MANAGER -> BadRequestException
    userFindFirst.mockResolvedValueOnce({
      id: SELLER_1,
      role: UserRole.MANAGER,
    });
    userCount.mockResolvedValueOnce(1);
    await expect(
      service.removeMember(ORG_A, MANAGER_1, SELLER_1),
    ).rejects.toThrow(BadRequestException);
    expect(userDelete).not.toHaveBeenCalled();
  });

  it('getOrganization retorna dados da organização atual', async () => {
    const { prisma, orgFindUnique } = makePrismaMock();
    orgFindUnique.mockResolvedValueOnce({
      id: ORG_A,
      name: 'Acme Sales',
      plan: Plan.ENTERPRISE,
      createdAt: new Date(),
      updatedAt: new Date(),
      _count: { users: 4 },
    });
    const service = new OrganizationsService(prisma);
    const org = await service.getOrganization(ORG_A);
    expect(org.name).toBe('Acme Sales');
    expect(org._count.users).toBe(4);
  });
});
