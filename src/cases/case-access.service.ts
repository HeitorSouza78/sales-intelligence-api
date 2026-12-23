import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CaseAuditAction,
  CaseMemberRole,
  Prisma,
  UserRole,
} from '@prisma/client';
import type { Request } from 'express';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { PrismaService } from '../prisma/prisma.service.js';

export interface AuditRequestContext {
  ip?: string | null;
  userAgent?: string | null;
}

export function extractCaseAuditContext(
  req?: Request | null,
): AuditRequestContext {
  if (!req) return {};
  const forwarded = req.headers?.['x-forwarded-for'];
  const ip =
    typeof forwarded === 'string'
      ? forwarded.split(',')[0].trim().slice(0, 80)
      : (req.ip ?? null);
  const userAgent =
    typeof req.headers?.['user-agent'] === 'string'
      ? req.headers['user-agent'].slice(0, 250)
      : null;
  return { ip, userAgent };
}

@Injectable()
export class CaseAccessService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Valida acesso de leitura ao processo com isolamento multi-tenant + ACL estrita de Segredo de Justiça (CPC Art. 189).
   * - Outra organização -> 404 NotFoundException (sem vazar existência).
   * - isSecretJustice === true -> SOMENTE usuários explicitamente listados em CaseMember (inclusive MANAGER recebe 403 se não for membro).
   * - isSecretJustice === false -> MANAGER vê todos; SELLER vê criados por ele ou como CaseMember (else 403).
   */
  async assertCanReadCase(actor: AuthenticatedUser, caseId: string) {
    const legalCase = await this.prisma.legalCase.findFirst({
      where: {
        id: caseId,
        organizationId: actor.organizationId,
      },
      include: {
        members: {
          where: { userId: actor.id },
          select: { id: true, role: true },
        },
      },
    });

    if (!legalCase) {
      throw new NotFoundException('Processo não encontrado.');
    }

    const membership = legalCase.members[0] ?? null;

    if (legalCase.isSecretJustice) {
      if (!membership) {
        throw new ForbiddenException(
          'Acesso negado: processo sob Segredo de Justiça restrito aos membros autorizados.',
        );
      }
      return { legalCase, membership };
    }

    if (actor.role === UserRole.MANAGER) {
      return { legalCase, membership };
    }

    if (legalCase.createdByUserId !== actor.id && !membership) {
      throw new ForbiddenException(
        'Você não tem permissão para acessar este processo.',
      );
    }

    return { legalCase, membership };
  }

  /**
   * Valida permissão de escrita/alteração no processo:
   * - Exige acesso de leitura (assertCanReadCase).
   * - Bloqueia explicitamente membros com papel CaseMemberRole.VIEWER (somente leitura).
   */
  async assertCanWriteCase(actor: AuthenticatedUser, caseId: string) {
    const { legalCase, membership } = await this.assertCanReadCase(
      actor,
      caseId,
    );

    if (membership?.role === CaseMemberRole.VIEWER) {
      throw new ForbiddenException(
        'Acesso somente leitura (VIEWER): você não tem permissão para modificar este processo.',
      );
    }

    return { legalCase, membership };
  }

  /**
   * Valida permissão de gestão do processo:
   * - Se isSecretJustice === true: exige CaseMember OWNER ou MANAGER que também seja CaseMember do processo.
   * - Se isSecretJustice === false: exige OWNER ou MANAGER da organização.
   */
  async assertCanManageCase(actor: AuthenticatedUser, caseId: string) {
    const { legalCase, membership } = await this.assertCanReadCase(
      actor,
      caseId,
    );

    if (legalCase.isSecretJustice) {
      const canManageSecret =
        membership !== null &&
        (membership.role === CaseMemberRole.OWNER ||
          actor.role === UserRole.MANAGER);
      if (!canManageSecret) {
        throw new ForbiddenException(
          'Acesso negado: apenas o responsável (OWNER) ou Sócio/Admin membro pode gerenciar este processo sob Segredo de Justiça.',
        );
      }
      return { legalCase, membership };
    }

    if (
      actor.role !== UserRole.MANAGER &&
      membership?.role !== CaseMemberRole.OWNER
    ) {
      throw new ForbiddenException(
        'Apenas o Sócio/Admin ou o responsável (OWNER) pode gerenciar este processo.',
      );
    }
    return { legalCase, membership };
  }

  /**
   * Retorna metadados de sigilo e IDs dos CaseMember autorizados para roteamento estrito de eventos Socket.IO.
   */
  async getCaseSecretRouting(
    caseId: string,
    organizationId: string,
  ): Promise<{ isSecretJustice: boolean; memberUserIds: string[] }> {
    const legalCase = await this.prisma.legalCase.findFirst({
      where: { id: caseId, organizationId },
      select: {
        isSecretJustice: true,
        members: { select: { userId: true } },
      },
    });
    if (!legalCase) {
      return { isSecretJustice: false, memberUserIds: [] };
    }
    return {
      isSecretJustice: legalCase.isSecretJustice,
      memberUserIds: legalCase.members.map((m) => m.userId),
    };
  }

  async recordAudit(params: {
    organizationId: string;
    caseId: string;
    userId?: string | null;
    action: CaseAuditAction;
    resourceType: 'CASE' | 'DOCUMENT' | 'HEARING' | 'MEMBER';
    resourceId?: string | null;
    req?: Request | null;
    ctx?: AuditRequestContext;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    const ctx = params.ctx ?? extractCaseAuditContext(params.req);
    await this.prisma.caseAuditLog.create({
      data: {
        organizationId: params.organizationId,
        caseId: params.caseId,
        userId: params.userId ?? null,
        action: params.action,
        resourceType: params.resourceType,
        resourceId: params.resourceId ?? null,
        ipAddress: ctx.ip ?? null,
        userAgent: ctx.userAgent ?? null,
        ...(params.metadata
          ? { metadata: params.metadata as Prisma.InputJsonValue }
          : {}),
      },
    });
  }
}
