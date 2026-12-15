import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  MeetingStatus,
  Prisma,
  ProposedActionStatus,
  UserRole,
} from '@prisma/client';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { CreateProspectAccountDto } from './dto/briefings.dto.js';

export const PUBLIC_EMAIL_DOMAINS = new Set<string>([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'hotmail.com.br',
  'live.com',
  'msn.com',
  'yahoo.com',
  'yahoo.com.br',
  'icloud.com',
  'me.com',
  'uol.com.br',
  'bol.com.br',
  'terra.com.br',
  'ig.com.br',
  'globo.com',
  'protonmail.com',
  'proton.me',
]);

/**
 * Normaliza um domínio corporativo a partir de um domínio ou e-mail.
 * Retorna `null` sempre que o domínio pertencer a um provedor público/gratuito,
 * impedindo colisões entre clientes diferentes (ex.: dois prospects com @gmail.com).
 */
export function extractCorporateDomain(
  emailOrDomain: string | null | undefined,
): string | null {
  if (!emailOrDomain) return null;
  const trimmed = emailOrDomain.trim().toLowerCase();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (candidate.includes('@')) {
    candidate = candidate.split('@').pop() ?? '';
  }
  candidate = candidate
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/.*$/, '')
    .trim();

  if (!candidate || !candidate.includes('.')) return null;
  if (PUBLIC_EMAIL_DOMAINS.has(candidate)) return null;
  return candidate;
}

interface HandoffPromiseRaw {
  category?: string;
  promise?: string;
  timestampSeconds?: number;
  riskLevel?: string;
  verified?: boolean;
  verbatimQuote?: string;
  segmentIds?: string[];
}

interface ObjectionRaw {
  category?: string;
  objection?: string;
  severity?: string;
  timestampSeconds?: number;
}

interface DealHealthRaw {
  status?: 'HOT' | 'WARM' | 'AT_RISK';
  winProbability?: number;
}

function asObj<T>(val: Prisma.JsonValue | null | undefined): T | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  return val as unknown as T;
}

function asArr<T>(val: Prisma.JsonValue | null | undefined): T[] {
  return Array.isArray(val) ? (val as unknown as T[]) : [];
}

@Injectable()
export class AccountsService {
  constructor(private readonly prisma: PrismaService) {}

  async resolveOrCreateAccount(
    organizationId: string,
    input: {
      name?: string;
      email?: string | null;
      domain?: string | null;
      crmDealId?: string | null;
      crmDealTitle?: string | null;
    },
  ) {
    const normalizedEmail = input.email?.trim().toLowerCase() || null;
    const corporateDomain =
      extractCorporateDomain(input.domain) ??
      extractCorporateDomain(normalizedEmail);

    // 1. Match por crmDealId (mais forte quando disponível)
    if (input.crmDealId) {
      const byDeal = await this.prisma.prospectAccount.findFirst({
        where: { organizationId, crmDealId: input.crmDealId },
      });
      if (byDeal) return byDeal;
    }

    // 2. Match por domínio corporativo (nunca domínios públicos como gmail.com)
    if (corporateDomain) {
      const byDomain = await this.prisma.prospectAccount.findFirst({
        where: { organizationId, domain: corporateDomain },
      });
      if (byDomain) return byDomain;
    }

    // 3. Para domínios públicos, match estritamente pelo e-mail completo
    if (normalizedEmail) {
      const byEmail = await this.prisma.prospectAccount.findFirst({
        where: { organizationId, primaryContactEmail: normalizedEmail },
      });
      if (byEmail) return byEmail;
    }

    const fallbackName =
      input.name?.trim() ||
      (corporateDomain
        ? corporateDomain.split('.')[0].replace(/^./, (c) => c.toUpperCase())
        : normalizedEmail || 'Nova Conta');

    return this.prisma.prospectAccount.create({
      data: {
        organizationId,
        name: fallbackName,
        domain: corporateDomain,
        primaryContactEmail: normalizedEmail,
        participantEmails: normalizedEmail ? [normalizedEmail] : [],
        crmDealId: input.crmDealId ?? null,
        crmDealTitle: input.crmDealTitle ?? null,
      },
    });
  }

  async createAccount(actor: AuthenticatedUser, dto: CreateProspectAccountDto) {
    const name = dto.name.trim();
    if (!name) {
      throw new BadRequestException('Informe o nome da conta.');
    }
    const normalizedEmail = dto.primaryContactEmail?.trim().toLowerCase() || null;
    const corporateDomain =
      extractCorporateDomain(dto.domain) ??
      extractCorporateDomain(normalizedEmail);

    const emails = Array.from(
      new Set(
        [
          ...(dto.participantEmails ?? []).map((e) => e.trim().toLowerCase()),
          ...(normalizedEmail ? [normalizedEmail] : []),
        ].filter(Boolean),
      ),
    );

    return this.prisma.prospectAccount.create({
      data: {
        organizationId: actor.organizationId,
        name,
        domain: corporateDomain,
        primaryContactEmail: normalizedEmail,
        participantEmails: emails as Prisma.InputJsonValue,
        crmDealId: dto.crmDealId?.trim() || null,
        crmDealTitle: dto.crmDealTitle?.trim() || null,
      },
    });
  }

  async listAccounts(actor: AuthenticatedUser, search?: string) {
    const q = search?.trim();
    const accounts = await this.prisma.prospectAccount.findMany({
      where: {
        organizationId: actor.organizationId,
        ...(q
          ? {
              OR: [
                { name: { contains: q, mode: 'insensitive' } },
                { domain: { contains: q, mode: 'insensitive' } },
                { primaryContactEmail: { contains: q, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      include: {
        meetings: {
          where: actor.role === UserRole.SELLER ? { userId: actor.id } : undefined,
          select: {
            id: true,
            status: true,
            scheduledAt: true,
            dealHealth: true,
            handoffAudit: true,
          },
          orderBy: { scheduledAt: 'desc' },
        },
        _count: {
          select: {
            preCallBriefings: true,
          },
        },
      },
      orderBy: [{ lastMeetingAt: 'desc' }, { updatedAt: 'desc' }],
    });

    return accounts.map((acc) => {
      let verifiedPromisesCount = 0;
      let lastDealStatus: 'HOT' | 'WARM' | 'AT_RISK' | null = null;

      for (const m of acc.meetings) {
        if (!lastDealStatus) {
          const dh = asObj<DealHealthRaw>(m.dealHealth);
          if (dh?.status) lastDealStatus = dh.status;
        }
        const ha = asObj<{ promises?: HandoffPromiseRaw[] }>(m.handoffAudit);
        for (const p of ha?.promises ?? []) {
          if (p.verified === true) verifiedPromisesCount += 1;
        }
      }

      return {
        id: acc.id,
        name: acc.name,
        domain: acc.domain,
        primaryContactEmail: acc.primaryContactEmail,
        crmDealId: acc.crmDealId,
        crmDealTitle: acc.crmDealTitle,
        lastMeetingAt: acc.lastMeetingAt ?? acc.meetings[0]?.scheduledAt ?? null,
        meetingsCount: acc.meetings.length,
        verifiedPromisesCount,
        briefingsCount: acc._count.preCallBriefings,
        lastDealStatus,
        createdAt: acc.createdAt,
        updatedAt: acc.updatedAt,
      };
    });
  }

  async getAccountDossier(actor: AuthenticatedUser, accountId: string) {
    const account = await this.prisma.prospectAccount.findFirst({
      where: { id: accountId, organizationId: actor.organizationId },
    });
    if (!account) {
      throw new NotFoundException('Conta não encontrada.');
    }

    const meetingWhere: Prisma.MeetingWhereInput = {
      organizationId: actor.organizationId,
      prospectAccountId: account.id,
      ...(actor.role === UserRole.SELLER ? { userId: actor.id } : {}),
    };

    const [meetings, briefings] = await Promise.all([
      this.prisma.meeting.findMany({
        where: meetingWhere,
        include: {
          complianceScore: { select: { score: true, notes: true } },
          proposedActions: {
            where: {
              status: {
                in: [
                  ProposedActionStatus.PROPOSED,
                  ProposedActionStatus.FAILED,
                ],
              },
            },
            select: { id: true, title: true, status: true, type: true },
          },
        },
        orderBy: { scheduledAt: 'desc' },
        take: 20,
      }),
      this.prisma.preCallBriefing.findMany({
        where: {
          organizationId: actor.organizationId,
          prospectAccountId: account.id,
          ...(actor.role === UserRole.SELLER ? { userId: actor.id } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
    ]);

    const verifiedPromises: Array<{
      text: string;
      verbatimQuote?: string;
      category?: string;
      riskLevel?: string;
      meetingId: string;
      meetingTitle: string;
      meetingDate: string;
      timestampSeconds?: number;
    }> = [];
    const openObjections: Array<{
      text: string;
      category?: string;
      severity?: string;
      meetingId: string;
      meetingTitle: string;
      timestampSeconds?: number;
    }> = [];
    const pendingActions: Array<{
      id: string;
      title: string;
      status: string;
      type: string;
      meetingId: string;
    }> = [];

    for (const m of meetings) {
      if (m.status === MeetingStatus.COMPLETED) {
        const ha = asObj<{ promises?: HandoffPromiseRaw[] }>(m.handoffAudit);
        for (const p of ha?.promises ?? []) {
          if (p.verified === true && p.promise) {
            verifiedPromises.push({
              text: p.promise,
              verbatimQuote: p.verbatimQuote,
              category: p.category,
              riskLevel: p.riskLevel,
              meetingId: m.id,
              meetingTitle: m.title,
              meetingDate: m.scheduledAt.toISOString(),
              timestampSeconds: p.timestampSeconds,
            });
          }
        }
        for (const obj of asArr<ObjectionRaw>(m.objections)) {
          if (obj.objection) {
            openObjections.push({
              text: obj.objection,
              category: obj.category,
              severity: obj.severity,
              meetingId: m.id,
              meetingTitle: m.title,
              timestampSeconds: obj.timestampSeconds,
            });
          }
        }
      }
      for (const act of m.proposedActions) {
        pendingActions.push({
          id: act.id,
          title: act.title,
          status: act.status,
          type: act.type,
          meetingId: m.id,
        });
      }
    }

    return {
      account,
      meetings: meetings.map((m) => ({
        id: m.id,
        title: m.title,
        status: m.status,
        isDemo: m.isDemo,
        scheduledAt: m.scheduledAt,
        complianceScore: m.complianceScore
          ? Number(m.complianceScore.score)
          : null,
        dealHealth: m.dealHealth,
      })),
      verifiedPromises,
      openObjections,
      pendingActions,
      briefings,
    };
  }

  async linkMeetingToAccount(
    actor: AuthenticatedUser,
    meetingId: string,
    prospectAccountId: string | null,
  ) {
    const meeting = await this.prisma.meeting.findFirst({
      where: { id: meetingId, organizationId: actor.organizationId },
      select: { id: true, userId: true, scheduledAt: true },
    });
    if (!meeting) {
      throw new NotFoundException('Reunião não encontrada.');
    }
    if (actor.role === UserRole.SELLER && meeting.userId !== actor.id) {
      throw new ForbiddenException(
        'Você só pode vincular contas às suas próprias reuniões.',
      );
    }

    if (prospectAccountId) {
      const account = await this.prisma.prospectAccount.findFirst({
        where: { id: prospectAccountId, organizationId: actor.organizationId },
        select: { id: true },
      });
      if (!account) {
        throw new NotFoundException('Conta não encontrada nesta organização.');
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.meeting.update({
        where: { id: meeting.id },
        data: { prospectAccountId },
      });
      await tx.meetingTranscriptChunk.updateMany({
        where: {
          meetingId: meeting.id,
          organizationId: actor.organizationId,
        },
        data: { prospectAccountId },
      });
      if (prospectAccountId) {
        await tx.prospectAccount.update({
          where: { id: prospectAccountId },
          data: { lastMeetingAt: meeting.scheduledAt },
        });
      }
    });

    return { meetingId: meeting.id, prospectAccountId };
  }
}
