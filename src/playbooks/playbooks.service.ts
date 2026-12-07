import { randomUUID } from 'node:crypto';
import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import type {
  CreatePlaybookDto,
  PlaybookCriterionDto,
  UpdatePlaybookDto,
} from './dto/playbook.dto.js';

export interface PlaybookCriterion {
  id: string;
  title: string;
  question: string;
  weight: number;
}

export interface PlaybookResponse {
  id: string;
  organizationId: string;
  name: string;
  methodology: string;
  description: string | null;
  criteria: PlaybookCriterion[];
  isDefault: boolean;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

function normalizeCriteria(
  raw: PlaybookCriterionDto[],
): PlaybookCriterion[] {
  return raw.map((item) => ({
    id: item.id?.trim() || randomUUID(),
    title: item.title.trim(),
    question: item.question.trim(),
    weight: Math.min(5, Math.max(1, Math.round(item.weight))),
  }));
}

function toPlaybookResponse(row: {
  id: string;
  organizationId: string;
  name: string;
  methodology: string;
  description: string | null;
  criteria: Prisma.JsonValue;
  isDefault: boolean;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}): PlaybookResponse {
  return {
    ...row,
    criteria: Array.isArray(row.criteria)
      ? (row.criteria as unknown as PlaybookCriterion[])
      : [],
  };
}

@Injectable()
export class PlaybooksService {
  constructor(private readonly prisma: PrismaService) {}

  async findAllByOrganization(
    organizationId: string,
  ): Promise<PlaybookResponse[]> {
    const rows = await this.prisma.playbook.findMany({
      where: { organizationId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });
    return rows.map(toPlaybookResponse);
  }

  async findOneById(
    organizationId: string,
    id: string,
  ): Promise<PlaybookResponse> {
    const row = await this.prisma.playbook.findFirst({
      where: { id, organizationId },
    });
    if (!row) {
      throw new NotFoundException('Playbook não encontrado.');
    }
    return toPlaybookResponse(row);
  }

  /** Uso interno autenticado por x-webhook-secret para a Lambda de IA carregar critérios. */
  async findForLambdaById(id: string): Promise<{
    id: string;
    name: string;
    methodology: string;
    criteria: PlaybookCriterion[];
  }> {
    const row = await this.prisma.playbook.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        methodology: true,
        criteria: true,
        isActive: true,
      },
    });
    if (!row || !row.isActive) {
      throw new NotFoundException('Playbook não encontrado.');
    }
    return {
      id: row.id,
      name: row.name,
      methodology: row.methodology,
      criteria: Array.isArray(row.criteria)
        ? (row.criteria as unknown as PlaybookCriterion[])
        : [],
    };
  }

  async create(
    organizationId: string,
    dto: CreatePlaybookDto,
  ): Promise<PlaybookResponse> {
    const criteria = normalizeCriteria(dto.criteria);
    const shouldBeDefault = dto.isDefault ?? false;

    const created = await this.prisma.$transaction(async (tx) => {
      if (shouldBeDefault) {
        await tx.playbook.updateMany({
          where: { organizationId, isDefault: true },
          data: { isDefault: false },
        });
      }

      return tx.playbook.create({
        data: {
          organizationId,
          name: dto.name.trim(),
          methodology: dto.methodology,
          description: dto.description?.trim() || null,
          criteria: criteria as unknown as Prisma.InputJsonValue,
          isDefault: shouldBeDefault,
          isActive: dto.isActive ?? true,
        },
      });
    });

    return toPlaybookResponse(created);
  }

  async update(
    organizationId: string,
    id: string,
    dto: UpdatePlaybookDto,
  ): Promise<PlaybookResponse> {
    const existing = await this.prisma.playbook.findFirst({
      where: { id, organizationId },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundException('Playbook não encontrado.');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      if (dto.isDefault === true) {
        await tx.playbook.updateMany({
          where: { organizationId, isDefault: true, id: { not: existing.id } },
          data: { isDefault: false },
        });
      }

      return tx.playbook.update({
        where: { id: existing.id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(dto.methodology !== undefined
            ? { methodology: dto.methodology }
            : {}),
          ...(dto.description !== undefined
            ? { description: dto.description.trim() || null }
            : {}),
          ...(dto.criteria !== undefined
            ? {
                criteria: normalizeCriteria(
                  dto.criteria,
                ) as unknown as Prisma.InputJsonValue,
              }
            : {}),
          ...(dto.isDefault !== undefined ? { isDefault: dto.isDefault } : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        },
      });
    });

    return toPlaybookResponse(updated);
  }

  async remove(organizationId: string, id: string): Promise<void> {
    const deleted = await this.prisma.playbook.deleteMany({
      where: { id, organizationId },
    });
    if (deleted.count === 0) {
      throw new NotFoundException('Playbook não encontrado.');
    }
  }
}
