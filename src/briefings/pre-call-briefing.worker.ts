import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import {
  Prisma,
  UserRole,
  WebhookDeliveryStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { BriefingsService } from './briefings.service.js';

const POLL_INTERVAL_MS = 5 * 60 * 1000; // 5 minutos
const LOOKAHEAD_MS = 30 * 60 * 1000; // próximos 30 minutos

@Injectable()
export class PreCallBriefingWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PreCallBriefingWorker.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private isRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly briefingsService: BriefingsService,
  ) {}

  onModuleInit(): void {
    if (
      process.env.NODE_ENV === 'test' ||
      process.env.VITEST === 'true' ||
      process.env.ENABLE_LEGACY_SALES_WORKERS !== 'true'
    ) {
      return;
    }
    this.timer = setInterval(() => {
      void this.runCycle().catch((err) => {
        this.logger.warn(
          `Falha no ciclo do PreCallBriefingWorker: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }, POLL_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Verifica reuniões agendadas para os próximos 30 minutos com ProspectAccount vinculada,
   * gera o PreCallBriefing de forma idempotente e enfileira `briefing.ready` no WebhookOutbox.
   */
  async runCycle(): Promise<number> {
    if (this.isRunning) return 0;
    this.isRunning = true;

    try {
      const now = new Date();
      const horizon = new Date(now.getTime() + LOOKAHEAD_MS);

      const upcomingMeetings = await this.prisma.meeting.findMany({
        where: {
          prospectAccountId: { not: null },
          scheduledAt: { gte: now, lte: horizon },
        },
        select: {
          id: true,
          organizationId: true,
          userId: true,
          prospectAccountId: true,
          scheduledAt: true,
          title: true,
          user: { select: { role: true } },
        },
        take: 20,
      });

      let dispatched = 0;
      for (const m of upcomingMeetings) {
        if (!m.prospectAccountId) continue;
        const calendarEventId = `meeting_upcoming:${m.id}`;

        const briefing = await this.briefingsService.generateBriefing(
          {
            id: m.userId,
            organizationId: m.organizationId,
            role: m.user?.role ?? UserRole.SELLER,
          },
          {
            prospectAccountId: m.prospectAccountId,
            calendarEventId,
            scheduledFor: m.scheduledAt.toISOString(),
            focusTopic: m.title,
          },
        );

        if (!briefing.dispatchedAt) {
          await this.enqueueBriefingWebhook(
            m.organizationId,
            briefing.id,
            m.id,
            briefing.summary,
          );
          await this.prisma.preCallBriefing.update({
            where: { id: briefing.id },
            data: { dispatchedAt: new Date() },
          });
          dispatched += 1;
        }
      }
      return dispatched;
    } finally {
      this.isRunning = false;
    }
  }

  private async enqueueBriefingWebhook(
    organizationId: string,
    briefingId: string,
    meetingId: string,
    summary: Prisma.JsonValue,
  ): Promise<void> {
    const endpoints = await this.prisma.webhookEndpoint.findMany({
      where: { organizationId, isActive: true },
      select: { id: true },
    });
    if (endpoints.length === 0) return;

    await this.prisma.webhookDelivery.createMany({
      data: endpoints.map((ep) => ({
        organizationId,
        webhookId: ep.id,
        meetingId,
        event: 'briefing.ready',
        idempotencyKey: `briefing:${briefingId}:endpoint:${ep.id}`,
        payload: {
          event: 'briefing.ready',
          timestamp: new Date().toISOString(),
          briefingId,
          meetingId,
          summary,
        } as Prisma.InputJsonValue,
        status: WebhookDeliveryStatus.PENDING,
        nextAttemptAt: new Date(),
      })),
      skipDuplicates: true,
    });
  }
}
