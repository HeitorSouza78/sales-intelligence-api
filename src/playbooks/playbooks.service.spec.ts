import { NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '@prisma/client';
import { vi } from 'vitest';
import { ROLES_KEY } from '../auth/roles.decorator.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PlaybooksController } from './playbooks.controller.js';
import { PlaybooksService } from './playbooks.service.js';

const ORG_A = '00000000-0000-4000-8000-000000000001';
const ORG_B = '00000000-0000-4000-8000-000000000002';
const PB_ID = '55555555-5555-4555-8555-555555555555';

const SAMPLE_CRITERIA = [
  {
    id: 'spin-1',
    title: 'Situação',
    question: 'O vendedor mapeou o cenário atual do cliente?',
    weight: 3,
  },
  {
    id: 'spin-2',
    title: 'Problema',
    question: 'O vendedor identificou dores claras?',
    weight: 5,
  },
];

describe('PlaybooksService & PlaybooksController (Multi-Tenant + RBAC)', () => {
  const createService = () => {
    const pbRow = {
      id: PB_ID,
      organizationId: ORG_A,
      name: 'SPIN Discovery',
      methodology: 'SPIN',
      description: 'Playbook padrão',
      criteria: SAMPLE_CRITERIA,
      isDefault: true,
      isActive: true,
      createdAt: new Date('2026-12-07T10:00:00Z'),
      updatedAt: new Date('2026-12-07T10:00:00Z'),
    };

    const txUpdateManyMock = vi.fn().mockResolvedValue({ count: 1 });
    const txCreateMock = vi.fn().mockResolvedValue(pbRow);
    const txUpdateMock = vi.fn().mockResolvedValue(pbRow);

    const tx = {
      playbook: {
        updateMany: txUpdateManyMock,
        create: txCreateMock,
        update: txUpdateMock,
      },
    };

    const findManyMock = vi.fn().mockResolvedValue([pbRow]);
    const findFirstMock = vi.fn().mockResolvedValue(pbRow);
    const findUniqueMock = vi.fn().mockResolvedValue(pbRow);
    const deleteManyMock = vi.fn().mockResolvedValue({ count: 1 });

    const prisma = {
      playbook: {
        findMany: findManyMock,
        findFirst: findFirstMock,
        findUnique: findUniqueMock,
        deleteMany: deleteManyMock,
      },
      $transaction: vi.fn(
        async (cb: (client: typeof tx) => Promise<unknown>) => cb(tx),
      ),
    } as unknown as PrismaService;

    const service = new PlaybooksService(prisma);
    return {
      service,
      pbRow,
      findManyMock,
      findFirstMock,
      deleteManyMock,
      txUpdateManyMock,
      txCreateMock,
      txUpdateMock,
    };
  };

  it('lista playbooks da organização do ator ordenados por padrão e data', async () => {
    const { service, findManyMock } = createService();

    const list = await service.findAllByOrganization(ORG_A);

    expect(list).toHaveLength(1);
    expect(list[0].name).toBe('SPIN Discovery');
    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: ORG_A },
      }),
    );
  });

  it('create com isDefault=true desmarca o default anterior na mesma organização dentro da transação', async () => {
    const { service, txUpdateManyMock, txCreateMock } = createService();

    const created = await service.create(ORG_A, {
      name: 'SPIN Discovery',
      methodology: 'SPIN',
      description: 'Playbook padrão',
      criteria: SAMPLE_CRITERIA,
      isDefault: true,
    });

    expect(created.isDefault).toBe(true);
    expect(txUpdateManyMock).toHaveBeenCalledWith({
      where: { organizationId: ORG_A, isDefault: true },
      data: { isDefault: false },
    });
    expect(txCreateMock).toHaveBeenCalledTimes(1);
  });

  it('isolamento multi-tenant: bloqueia Org B ao ler, editar ou excluir playbook da Org A (404)', async () => {
    const { service, findFirstMock, deleteManyMock } = createService();
    findFirstMock.mockResolvedValue(null);
    deleteManyMock.mockResolvedValue({ count: 0 });

    await expect(service.findOneById(ORG_B, PB_ID)).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      service.update(ORG_B, PB_ID, { name: 'Hack' }),
    ).rejects.toThrow(NotFoundException);
    await expect(service.remove(ORG_B, PB_ID)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('update com isDefault=true desmarca outros playbooks padrão da organização', async () => {
    const { service, txUpdateManyMock, txUpdateMock } = createService();

    await service.update(ORG_A, PB_ID, { isDefault: true });

    expect(txUpdateManyMock).toHaveBeenCalledWith({
      where: {
        organizationId: ORG_A,
        isDefault: true,
        id: { not: PB_ID },
      },
      data: { isDefault: false },
    });
    expect(txUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: PB_ID } }),
    );
  });

  it('remove exclui playbook pertencente à organização via deleteMany', async () => {
    const { service, deleteManyMock } = createService();

    await service.remove(ORG_A, PB_ID);

    expect(deleteManyMock).toHaveBeenCalledWith({
      where: { id: PB_ID, organizationId: ORG_A },
    });
  });

  it('RBAC no PlaybooksController: create/update/remove exigem MANAGER; findAll permite SELLER', () => {
    const reflector = new Reflector();
    const getHandler = (name: keyof PlaybooksController): object =>
      Object.getOwnPropertyDescriptor(PlaybooksController.prototype, name)
        ?.value as object;

    const createRoles = reflector.get<UserRole[]>(
      ROLES_KEY,
      getHandler('create'),
    );
    const updateRoles = reflector.get<UserRole[]>(
      ROLES_KEY,
      getHandler('update'),
    );
    const removeRoles = reflector.get<UserRole[]>(
      ROLES_KEY,
      getHandler('remove'),
    );
    const findAllRoles = reflector.get<UserRole[] | undefined>(
      ROLES_KEY,
      getHandler('findAll'),
    );

    expect(createRoles).toEqual([UserRole.MANAGER]);
    expect(updateRoles).toEqual([UserRole.MANAGER]);
    expect(removeRoles).toEqual([UserRole.MANAGER]);
    expect(findAllRoles).toBeUndefined();
  });
});
