import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  BotStatus,
  MediaType,
  MeetingSource,
  MeetingStatus,
  Plan,
} from '@prisma/client';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { QuotaService } from '../billing/quota.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

export type ConsentDisclosureMode =
  | 'BOT_BANNER'
  | 'VERBAL_DISCLOSURE_CONFIRMED';

export interface CreateIngressMeetingInput {
  actor: AuthenticatedUser;
  meetingId?: string;
  title: string;
  source: MeetingSource;
  mediaType: MediaType;
  mediaMimeType?: string | null;
  mediaS3Key: string;
  videoUrl: string;
  playbookId?: string | null;
  recordingConsentConfirmed: boolean;
  consentDisclosureMode: ConsentDisclosureMode;
  externalMeetingUrl?: string | null;
  externalBotId?: string | null;
  botStatus?: BotStatus | null;
  scheduledAt?: Date;
}

export interface CreatedIngressMeeting {
  meetingId: string;
  organizationId: string;
  plan: Plan;
  playbookId: string | null;
  playbookName: string | null;
}

const BOT_SOURCES = new Set<MeetingSource>([
  MeetingSource.BOT_MEET,
  MeetingSource.BOT_ZOOM,
  MeetingSource.BOT_TEAMS,
]);

@Injectable()
export class CaptureIngressService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly quotaService?: QuotaService,
  ) {}

  /**
   * Ponto unificado de criação de Meeting para qualquer fonte (Áudio Direto,
   * WhatsApp, Ligação, Vídeo MP4, Link MP4 e Bot), aplicando quotas, Kill-Switch,
   * validação de playbook na organização e conformidade LGPD em um só lugar.
   */
  async createMeetingForCapture(
    input: CreateIngressMeetingInput,
  ): Promise<CreatedIngressMeeting> {
    if (!input.recordingConsentConfirmed) {
      throw new BadRequestException(
        'É obrigatório confirmar o aviso de gravação aos participantes (LGPD) antes de enviar esta captura.',
      );
    }

    if (BOT_SOURCES.has(input.source)) {
      await this.quotaService?.assertCanUseBot(input.actor.organizationId);
    } else {
      await this.quotaService?.assertCanUploadMeeting(
        input.actor.organizationId,
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { id: input.actor.id },
      select: {
        id: true,
        organizationId: true,
        plan: true,
        organization: { select: { plan: true } },
      },
    });
    if (!user) {
      throw new NotFoundException('Usuário não encontrado.');
    }

    let resolvedPlaybookId: string | null = null;
    let resolvedPlaybookName: string | null = null;
    if (input.playbookId) {
      const pb = await this.prisma.playbook.findFirst({
        where: {
          id: input.playbookId,
          organizationId: user.organizationId,
          isActive: true,
        },
        select: { id: true, name: true },
      });
      if (!pb) {
        throw new NotFoundException(
          'Playbook não encontrado nesta organização.',
        );
      }
      resolvedPlaybookId = pb.id;
      resolvedPlaybookName = pb.name;
    }

    const meetingId = input.meetingId ?? randomUUID();
    const now = new Date();

    await this.prisma.meeting.create({
      data: {
        id: meetingId,
        organizationId: user.organizationId,
        userId: user.id,
        title: input.title.trim(),
        scheduledAt: input.scheduledAt ?? now,
        videoUrl: input.videoUrl,
        mediaType: input.mediaType,
        mediaMimeType: input.mediaMimeType ?? null,
        mediaS3Key: input.mediaS3Key,
        status: MeetingStatus.PENDING,
        source: input.source,
        externalMeetingUrl: input.externalMeetingUrl ?? null,
        externalBotId: input.externalBotId ?? null,
        botStatus: input.botStatus ?? null,
        recordingConsentConfirmed: true,
        recordingConsentConfirmedAt: now,
        consentDisclosureMode: input.consentDisclosureMode,
        ...(resolvedPlaybookId ? { playbookId: resolvedPlaybookId } : {}),
      },
    });

    return {
      meetingId,
      organizationId: user.organizationId,
      plan: user.organization?.plan ?? user.plan,
      playbookId: resolvedPlaybookId,
      playbookName: resolvedPlaybookName,
    };
  }
}
