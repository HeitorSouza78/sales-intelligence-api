import { randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { type Plan, UserRole } from '@prisma/client';
import { hashInviteToken } from '../auth/auth.service.js';
import { QuotaService } from '../billing/quota.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type {
  CreateInviteDto,
  UpdateMemberRoleDto,
  UpdateOrganizationDto,
  UpdatePrivacyDto,
} from './dto/organization.dto.js';

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 dias
const DEFAULT_FRONTEND_URL = 'https://sales-intelligence-web-delta.vercel.app';

export interface OrganizationSummary {
  id: string;
  name: string;
  plan: Plan;
  createdAt: Date;
  updatedAt: Date;
  _count: {
    users: number;
  };
}

export interface OrganizationMemberItem {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  createdAt: Date;
  meetingsCount: number;
}

export interface PendingInviteItem {
  id: string;
  email: string;
  role: UserRole;
  expiresAt: Date;
  createdAt: Date;
}

export interface OrganizationMembersResponse {
  members: OrganizationMemberItem[];
  pendingInvites: PendingInviteItem[];
}

export interface CreatedInviteResponse {
  id: string;
  email: string;
  role: UserRole;
  expiresAt: Date;
  inviteToken: string;
  inviteUrl: string;
}

export interface InvitePreviewResponse {
  organizationName: string;
  email: string;
  role: UserRole;
  expiresAt: Date;
}

@Injectable()
export class OrganizationsService {
  private readonly frontendUrl: string;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() config?: ConfigService,
    @Optional() private readonly quotaService?: QuotaService,
  ) {
    const rawFrontendUrl =
      config?.get<string>('FRONTEND_URL') ??
      process.env.FRONTEND_URL ??
      DEFAULT_FRONTEND_URL;
    this.frontendUrl = rawFrontendUrl.replace(/\/+$/, '');
  }

  async getOrganization(organizationId: string): Promise<OrganizationSummary> {
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        id: true,
        name: true,
        plan: true,
        createdAt: true,
        updatedAt: true,
        _count: {
          select: { users: true },
        },
      },
    });

    if (!org) {
      throw new NotFoundException('Organização não encontrada.');
    }
    return org;
  }

  async updateOrganization(
    organizationId: string,
    dto: UpdateOrganizationDto,
  ): Promise<OrganizationSummary> {
    const updated = await this.prisma.organization.update({
      where: { id: organizationId },
      data: { name: dto.name.trim() },
      select: {
        id: true,
        name: true,
        plan: true,
        createdAt: true,
        updatedAt: true,
        _count: {
          select: { users: true },
        },
      },
    });
    return updated;
  }

  async updatePrivacy(
    organizationId: string,
    dto: UpdatePrivacyDto,
  ): Promise<{
    id: string;
    retentionDays: number;
    recordingConsentPolicyAcceptedAt: Date | null;
  }> {
    return this.prisma.organization.update({
      where: { id: organizationId },
      data: {
        ...(dto.retentionDays !== undefined
          ? { retentionDays: dto.retentionDays }
          : {}),
        ...(dto.acceptConsentPolicy
          ? { recordingConsentPolicyAcceptedAt: new Date() }
          : {}),
      },
      select: {
        id: true,
        retentionDays: true,
        recordingConsentPolicyAcceptedAt: true,
      },
    });
  }

  async listMembersAndInvites(
    organizationId: string,
  ): Promise<OrganizationMembersResponse> {
    const now = new Date();
    const [users, invites] = await Promise.all([
      this.prisma.user.findMany({
        where: { organizationId },
        orderBy: [{ role: 'desc' }, { createdAt: 'asc' }],
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          createdAt: true,
          _count: {
            select: { meetings: true },
          },
        },
      }),
      this.prisma.organizationInvite.findMany({
        where: {
          organizationId,
          acceptedAt: null,
          expiresAt: { gt: now },
        },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          email: true,
          role: true,
          expiresAt: true,
          createdAt: true,
        },
      }),
    ]);

    return {
      members: users.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        createdAt: u.createdAt,
        meetingsCount: u._count.meetings,
      })),
      pendingInvites: invites,
    };
  }

  async createInvite(
    organizationId: string,
    invitedById: string,
    dto: CreateInviteDto,
  ): Promise<CreatedInviteResponse> {
    await this.quotaService?.assertCanInviteMember(organizationId);
    const normalizedEmail = dto.email.trim().toLowerCase();

    const existingMember = await this.prisma.user.findFirst({
      where: { organizationId, email: normalizedEmail },
      select: { id: true },
    });

    if (existingMember) {
      throw new ConflictException(
        'Este e-mail já pertence a um membro da organização.',
      );
    }

    const rawToken = randomBytes(32).toString('hex');
    const tokenHash = hashInviteToken(rawToken);
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);

    const invite = await this.prisma.organizationInvite.create({
      data: {
        organizationId,
        email: normalizedEmail,
        role: dto.role,
        tokenHash,
        invitedById,
        expiresAt,
      },
      select: {
        id: true,
        email: true,
        role: true,
        expiresAt: true,
      },
    });

    return {
      ...invite,
      inviteToken: rawToken,
      inviteUrl: `${this.frontendUrl}/register?invite=${rawToken}`,
    };
  }

  async revokeInvite(
    organizationId: string,
    inviteId: string,
  ): Promise<void> {
    const deleted = await this.prisma.organizationInvite.deleteMany({
      where: {
        id: inviteId,
        organizationId,
        acceptedAt: null,
      },
    });

    if (deleted.count === 0) {
      throw new NotFoundException('Convite não encontrado.');
    }
  }

  async updateMemberRole(
    organizationId: string,
    memberId: string,
    dto: UpdateMemberRoleDto,
  ): Promise<OrganizationMemberItem> {
    const member = await this.prisma.user.findFirst({
      where: { id: memberId, organizationId },
      select: { id: true, role: true },
    });

    if (!member) {
      throw new NotFoundException('Membro não encontrado na organização.');
    }

    // Impede rebaixar o último MANAGER da organização
    if (member.role === UserRole.MANAGER && dto.role !== UserRole.MANAGER) {
      const managersCount = await this.prisma.user.count({
        where: { organizationId, role: UserRole.MANAGER },
      });
      if (managersCount <= 1) {
        throw new BadRequestException(
          'Não é possível rebaixar o último gestor da organização.',
        );
      }
    }

    const updated = await this.prisma.user.update({
      where: { id: member.id },
      data: { role: dto.role },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        createdAt: true,
        _count: { select: { meetings: true } },
      },
    });

    return {
      id: updated.id,
      name: updated.name,
      email: updated.email,
      role: updated.role,
      createdAt: updated.createdAt,
      meetingsCount: updated._count.meetings,
    };
  }

  async removeMember(
    organizationId: string,
    actorUserId: string,
    memberId: string,
  ): Promise<void> {
    if (memberId === actorUserId) {
      throw new BadRequestException(
        'Você não pode remover a própria conta da organização.',
      );
    }

    const member = await this.prisma.user.findFirst({
      where: { id: memberId, organizationId },
      select: { id: true, role: true },
    });

    if (!member) {
      throw new NotFoundException('Membro não encontrado na organização.');
    }

    if (member.role === UserRole.MANAGER) {
      const managersCount = await this.prisma.user.count({
        where: { organizationId, role: UserRole.MANAGER },
      });
      if (managersCount <= 1) {
        throw new BadRequestException(
          'Não é possível remover o último gestor da organização.',
        );
      }
    }

    await this.prisma.user.delete({
      where: { id: member.id },
    });
  }

  async previewInvite(rawToken: string): Promise<InvitePreviewResponse> {
    const trimmed = rawToken?.trim();
    if (!trimmed || trimmed.length < 16) {
      throw new BadRequestException('Token de convite inválido.');
    }

    const tokenHash = hashInviteToken(trimmed);
    const invite = await this.prisma.organizationInvite.findUnique({
      where: { tokenHash },
      select: {
        email: true,
        role: true,
        expiresAt: true,
        acceptedAt: true,
        organization: {
          select: { name: true },
        },
      },
    });

    if (
      !invite ||
      invite.acceptedAt !== null ||
      invite.expiresAt.getTime() <= Date.now()
    ) {
      throw new NotFoundException('Convite inválido, utilizado ou expirado.');
    }

    return {
      organizationName: invite.organization.name,
      email: invite.email,
      role: invite.role,
      expiresAt: invite.expiresAt,
    };
  }
}
