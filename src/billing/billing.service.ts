import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CreditLedgerType,
  Plan,
  Prisma,
  SubscriptionStatus,
  UserRole,
} from '@prisma/client';
import Stripe from 'stripe';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  type CanonicalPlanCode,
  CREDIT_PACK_KEYS,
  type CreditPackDefinition,
  type CreditPackKey,
  CREDIT_PACKS_CATALOG,
  OITIVA_SUBSCRIPTION_PLANS,
  PAID_PLANS_ORDER,
  type PaidPlanCode,
  PLAN_CATALOG,
  type PlanDefinition,
  type PlanFeatures,
} from './plan-catalog.js';
import { QuotaService } from './quota.service.js';
import { UsageLedgerService } from './usage-ledger.service.js';

export interface BillingObservability {
  cycleCostBrlCents: number;
  costCapBrlCents: number;
  processingPaused: boolean;
  processingPausedReason: string | null;
  avgTotalProcessingMs: number | null;
  totalDiscardedUnverifiedPromises: number;
  retentionDays: number;
  recordingConsentPolicyAcceptedAt: string | null;
}

export interface CreditLedgerItemDto {
  id: string;
  type: CreditLedgerType;
  packKey: string | null;
  minutesDelta: number;
  balanceAfter: number;
  amountCentsBrl: number | null;
  meetingId: string | null;
  description: string;
  expiresAt: string | null;
  createdAt: string;
}

export interface BillingStatusResponse {
  brandName: 'Oitiva';
  plan: CanonicalPlanCode;
  planName: string;
  subscriptionStatus: SubscriptionStatus;
  trialEndsAt: string | null;
  trialDaysRemaining: number | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  hasStripeCustomer: boolean;
  stripeConfigured: boolean;
  monthlyMinutesUsed: number;
  monthlyMinutesLimit: number;
  creditMinutesBalance: number;
  creditMinutesExpiresAt: string | null;
  usage: {
    uploadMinutes: number;
    botMinutes: number;
    meetingsCount: number;
    roleplaySessions: number;
    seats: number;
  };
  limits: {
    maxUsers: number;
    maxMeetingsTotal: number | null;
    maxMeetingMinutes: number | null;
    uploadMinutesPerCycle: number;
    botMinutesPerCycle: number;
    roleplaySessionsPerCycle: number;
  };
  features: PlanFeatures;
  catalog: PlanDefinition[];
  subscriptionPlans: PlanDefinition[];
  creditPacks: CreditPackDefinition[];
  creditHistory: CreditLedgerItemDto[];
  observability?: BillingObservability | null;
}

const DEFAULT_FRONTEND_URL = 'https://sales-intelligence-web-delta.vercel.app';

function mapStripeSubscriptionStatus(status: string): SubscriptionStatus {
  switch (status) {
    case 'active':
      return SubscriptionStatus.ACTIVE;
    case 'trialing':
      return SubscriptionStatus.TRIALING;
    case 'past_due':
    case 'unpaid':
    case 'incomplete':
      return SubscriptionStatus.PAST_DUE;
    case 'canceled':
    case 'incomplete_expired':
      return SubscriptionStatus.CANCELED;
    default:
      return SubscriptionStatus.ACTIVE;
  }
}

function extractSubscriptionPeriodDates(sub: Stripe.Subscription): {
  start: Date | null;
  end: Date | null;
} {
  const raw = sub as unknown as {
    current_period_start?: number;
    current_period_end?: number;
    items?: {
      data?: Array<{
        current_period_start?: number;
        current_period_end?: number;
      }>;
    };
  };
  const startSec =
    raw.current_period_start ?? raw.items?.data?.[0]?.current_period_start;
  const endSec =
    raw.current_period_end ?? raw.items?.data?.[0]?.current_period_end;
  return {
    start: typeof startSec === 'number' ? new Date(startSec * 1000) : null,
    end: typeof endSec === 'number' ? new Date(endSec * 1000) : null,
  };
}

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);
  private readonly stripe: Stripe | null;
  private readonly webhookSecret: string;
  private readonly frontendUrl: string;
  private readonly priceIds: Record<PaidPlanCode, string>;
  private readonly packPriceIds: Record<CreditPackKey, string>;
  private readonly enablePix: boolean;

  constructor(
    private readonly prisma: PrismaService,
    private readonly quotaService: QuotaService,
    config: ConfigService,
    @Optional() stripeClient?: Stripe,
    @Optional() private readonly usageLedgerService?: UsageLedgerService,
  ) {
    const secretKey = (config.get<string>('STRIPE_SECRET_KEY') ?? '').trim();
    this.webhookSecret = (
      config.get<string>('STRIPE_WEBHOOK_SECRET') ?? ''
    ).trim();
    const rawFrontendUrl = (
      config.get<string>('APP_URL') ||
      config.get<string>('FRONTEND_URL') ||
      DEFAULT_FRONTEND_URL
    ).trim();
    this.frontendUrl = rawFrontendUrl.replace(/\/+$/, '');

    this.priceIds = {
      SOLO: (config.get<string>('STRIPE_PRICE_SOLO') ?? '').trim(),
      STARTER: (config.get<string>('STRIPE_PRICE_STARTER') ?? '').trim(),
      GROWTH: (
        config.get<string>('STRIPE_PRICE_ESCRITORIO') ||
        config.get<string>('STRIPE_PRICE_GROWTH') ||
        ''
      ).trim(),
      SCALE: (
        config.get<string>('STRIPE_PRICE_BANCA') ||
        config.get<string>('STRIPE_PRICE_SCALE') ||
        ''
      ).trim(),
    };

    this.packPriceIds = {
      PACK_5H: (config.get<string>('STRIPE_PRICE_PACK_5H') ?? '').trim(),
      PACK_15H: (config.get<string>('STRIPE_PRICE_PACK_15H') ?? '').trim(),
      TOPUP_10H: (config.get<string>('STRIPE_PRICE_TOPUP_10H') ?? '').trim(),
    };

    this.enablePix =
      (config.get<string>('STRIPE_ENABLE_PIX') ?? 'false')
        .trim()
        .toLowerCase() === 'true';

    this.stripe = stripeClient ?? (secretKey ? new Stripe(secretKey) : null);
  }

  async getStatus(actor: AuthenticatedUser): Promise<BillingStatusResponse> {
    const snapshot = await this.quotaService.getOrganizationUsage(
      actor.organizationId,
    );
    const def = snapshot.planDefinition;

    let observability: BillingObservability | null = null;
    if (actor.role === UserRole.MANAGER) {
      const ledgerMetrics = this.usageLedgerService
        ? await this.usageLedgerService.getCycleObservability(
            actor.organizationId,
            snapshot.currentPeriodStart,
            snapshot.currentPeriodEnd,
          )
        : {
            cycleCostBrlCents: snapshot.cycleCostBrlCents,
            avgTotalProcessingMs: null,
            totalDiscardedUnverifiedPromises: 0,
          };

      observability = {
        cycleCostBrlCents: ledgerMetrics.cycleCostBrlCents,
        costCapBrlCents: snapshot.costCapBrlCents,
        processingPaused: snapshot.processingPaused,
        processingPausedReason: snapshot.processingPausedReason,
        avgTotalProcessingMs: ledgerMetrics.avgTotalProcessingMs,
        totalDiscardedUnverifiedPromises:
          ledgerMetrics.totalDiscardedUnverifiedPromises,
        retentionDays: snapshot.retentionDays,
        recordingConsentPolicyAcceptedAt:
          snapshot.recordingConsentPolicyAcceptedAt
            ? snapshot.recordingConsentPolicyAcceptedAt.toISOString()
            : null,
      };
    }

    const rawCreditHistory = this.prisma.creditLedger
      ? await this.prisma.creditLedger.findMany({
          where: { organizationId: actor.organizationId },
          orderBy: { createdAt: 'desc' },
          take: 20,
        })
      : [];

    return {
      brandName: 'Oitiva',
      plan: snapshot.plan,
      planName: def.name,
      subscriptionStatus: snapshot.subscriptionStatus,
      trialEndsAt: snapshot.trialEndsAt
        ? snapshot.trialEndsAt.toISOString()
        : null,
      trialDaysRemaining: snapshot.trialDaysRemaining,
      currentPeriodStart: snapshot.currentPeriodStart
        ? snapshot.currentPeriodStart.toISOString()
        : null,
      currentPeriodEnd: snapshot.currentPeriodEnd
        ? snapshot.currentPeriodEnd.toISOString()
        : null,
      cancelAtPeriodEnd: snapshot.cancelAtPeriodEnd,
      hasStripeCustomer: Boolean(snapshot.stripeCustomerId),
      stripeConfigured: Boolean(this.stripe),
      monthlyMinutesUsed: snapshot.uploadMinutesUsed,
      monthlyMinutesLimit: def.uploadMinutesPerCycle,
      creditMinutesBalance: snapshot.creditMinutesBalance,
      creditMinutesExpiresAt: snapshot.creditMinutesExpiresAt
        ? snapshot.creditMinutesExpiresAt.toISOString()
        : null,
      usage: {
        uploadMinutes: snapshot.uploadMinutesUsed,
        botMinutes: snapshot.botMinutesUsed,
        meetingsCount: snapshot.meetingsCountUsed,
        roleplaySessions: snapshot.roleplaySessionsUsed,
        seats: snapshot.seatsUsed,
      },
      limits: {
        maxUsers: def.maxUsers,
        maxMeetingsTotal: def.maxMeetingsTotal ?? null,
        maxMeetingMinutes: def.maxMeetingMinutes ?? null,
        uploadMinutesPerCycle: def.uploadMinutesPerCycle,
        botMinutesPerCycle: def.botMinutesPerCycle,
        roleplaySessionsPerCycle: def.roleplaySessionsPerCycle,
      },
      features: def.features,
      catalog: OITIVA_SUBSCRIPTION_PLANS.map((code) => PLAN_CATALOG[code]),
      subscriptionPlans: OITIVA_SUBSCRIPTION_PLANS.map(
        (code) => PLAN_CATALOG[code],
      ),
      creditPacks: CREDIT_PACK_KEYS.map((key) => CREDIT_PACKS_CATALOG[key]),
      creditHistory: rawCreditHistory.map((row) => ({
        id: row.id,
        type: row.type,
        packKey: row.packKey ?? null,
        minutesDelta: row.minutesDelta,
        balanceAfter: row.balanceAfter,
        amountCentsBrl: row.amountCentsBrl ?? null,
        meetingId: row.meetingId ?? null,
        description: row.description,
        expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
        createdAt: row.createdAt.toISOString(),
      })),
      observability,
    };
  }

  async createCheckoutSession(
    actor: AuthenticatedUser,
    targetPlan: PaidPlanCode,
  ): Promise<{ url: string }> {
    const priceEnvVar = `STRIPE_PRICE_${targetPlan}`;
    const priceId = this.priceIds[targetPlan];

    if (!this.stripe || !priceId) {
      throw new ServiceUnavailableException(
        `O checkout Stripe ainda não está configurado neste ambiente. Configure STRIPE_SECRET_KEY e ${priceEnvVar} nas variáveis de ambiente do Render.`,
      );
    }

    const org = await this.prisma.organization.findUnique({
      where: { id: actor.organizationId },
      select: {
        id: true,
        name: true,
        stripeCustomerId: true,
        users: {
          where: { id: actor.id },
          select: { email: true },
          take: 1,
        },
      },
    });
    if (!org) {
      throw new NotFoundException('Organização não encontrada.');
    }

    let customerId = org.stripeCustomerId;
    if (!customerId) {
      const actorEmail = org.users?.[0]?.email;
      const customer = await this.stripe.customers.create({
        ...(actorEmail ? { email: actorEmail } : {}),
        name: org.name,
        metadata: {
          organizationId: org.id,
        },
      });
      customerId = customer.id;
      await this.prisma.organization.update({
        where: { id: org.id },
        data: { stripeCustomerId: customerId },
      });
    }

    const session = await this.stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: customerId,
      client_reference_id: org.id,
      line_items: [{ price: priceId, quantity: 1 }],
      metadata: {
        organizationId: org.id,
        targetPlan,
      },
      subscription_data: {
        metadata: {
          organizationId: org.id,
          targetPlan,
        },
      },
      success_url: `${this.frontendUrl}/billing?checkout=success`,
      cancel_url: `${this.frontendUrl}/billing?checkout=canceled`,
    });

    if (!session.url) {
      throw new ServiceUnavailableException(
        'Stripe não retornou uma URL de checkout válida.',
      );
    }

    return { url: session.url };
  }

  async createCreditPackCheckoutSession(
    actor: AuthenticatedUser,
    packKey: CreditPackKey,
  ): Promise<{ url: string }> {
    const pack = CREDIT_PACKS_CATALOG[packKey];
    if (!pack) {
      throw new BadRequestException('Pacote de horas inválido.');
    }

    const org = await this.prisma.organization.findUnique({
      where: { id: actor.organizationId },
      select: {
        id: true,
        name: true,
        subscriptionStatus: true,
        stripeCustomerId: true,
        users: {
          where: { id: actor.id },
          select: { email: true },
          take: 1,
        },
      },
    });
    if (!org) {
      throw new NotFoundException('Organização não encontrada.');
    }

    if (
      pack.subscribersOnly &&
      org.subscriptionStatus !== SubscriptionStatus.ACTIVE
    ) {
      throw new BadRequestException(
        'A Recarga Assinante (+10h) é exclusiva para organizações com assinatura mensal ativa (Escritório ou Banca).',
      );
    }

    const priceId = this.packPriceIds[packKey];
    if (!this.stripe || !priceId) {
      throw new ServiceUnavailableException(
        `O checkout Stripe para ${pack.name} ainda não está configurado neste ambiente. Configure STRIPE_SECRET_KEY e ${pack.stripePriceEnvVar}.`,
      );
    }

    let customerId = org.stripeCustomerId;
    if (!customerId) {
      const actorEmail = org.users?.[0]?.email;
      const customer = await this.stripe.customers.create({
        ...(actorEmail ? { email: actorEmail } : {}),
        name: org.name,
        metadata: { organizationId: org.id },
      });
      customerId = customer.id;
      await this.prisma.organization.update({
        where: { id: org.id },
        data: { stripeCustomerId: customerId },
      });
    }

    const extraPixParams = this.enablePix
      ? ({ payment_method_types: ['card', 'pix'] } as Record<string, unknown>)
      : {};

    const session = await this.stripe.checkout.sessions.create({
      mode: 'payment',
      customer: customerId,
      client_reference_id: org.id,
      ...extraPixParams,
      line_items: [{ price: priceId, quantity: 1 }],
      metadata: {
        organizationId: org.id,
        packKey: pack.key,
        minutesToCredit: String(pack.minutes),
        checkoutKind: 'CREDIT_PACK',
      },
      success_url: `${this.frontendUrl}/billing?checkout=pack_success&pack=${pack.key}`,
      cancel_url: `${this.frontendUrl}/billing?checkout=canceled`,
    });

    if (!session.url) {
      throw new ServiceUnavailableException(
        'Stripe não retornou uma URL de checkout válida.',
      );
    }

    return { url: session.url };
  }

  async createPortalSession(actor: AuthenticatedUser): Promise<{ url: string }> {
    if (!this.stripe) {
      throw new ServiceUnavailableException(
        'O portal de faturamento Stripe não está configurado neste ambiente (STRIPE_SECRET_KEY ausente).',
      );
    }

    const org = await this.prisma.organization.findUnique({
      where: { id: actor.organizationId },
      select: { stripeCustomerId: true },
    });

    if (!org?.stripeCustomerId) {
      throw new BadRequestException(
        'Sua organização ainda não possui uma assinatura Stripe ativa. Escolha um plano primeiro.',
      );
    }

    const portal = await this.stripe.billingPortal.sessions.create({
      customer: org.stripeCustomerId,
      return_url: `${this.frontendUrl}/billing`,
    });

    return { url: portal.url };
  }

  async handleStripeWebhook(
    rawBody: Buffer | undefined,
    signature: string | undefined,
  ): Promise<{ received: true; duplicate?: boolean }> {
    if (!this.stripe || !this.webhookSecret) {
      throw new ServiceUnavailableException(
        'Webhook Stripe não configurado neste ambiente (STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET).',
      );
    }
    if (!rawBody || !signature) {
      throw new BadRequestException('Assinatura Stripe ausente.');
    }

    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(
        rawBody,
        signature,
        this.webhookSecret,
      );
    } catch {
      throw new BadRequestException('Assinatura Stripe inválida.');
    }

    // Idempotência estrita via tabela stripe_webhook_events
    try {
      await this.prisma.stripeWebhookEvent.create({
        data: {
          stripeEventId: event.id,
          type: event.type,
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.log(`[Stripe Webhook Duplicado] eventId=${event.id}`);
        return { received: true, duplicate: true };
      }
      throw error;
    }

    switch (event.type) {
      case 'checkout.session.completed': {
        await this.handleCheckoutCompleted(event.data.object);
        break;
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated': {
        await this.handleSubscriptionUpserted(event.data.object);
        break;
      }
      case 'customer.subscription.deleted': {
        await this.handleSubscriptionDeleted(event.data.object);
        break;
      }
      case 'invoice.payment_failed': {
        await this.handleInvoicePaymentFailed(event.data.object);
        break;
      }
      case 'invoice.payment_succeeded': {
        await this.handleInvoicePaymentSucceeded(event.data.object);
        break;
      }
      default:
        break;
    }

    return { received: true };
  }

  private resolvePlanFromPriceOrMetadata(
    priceId: string | null | undefined,
    metadataPlan: string | null | undefined,
  ): Plan | null {
    if (priceId) {
      for (const code of PAID_PLANS_ORDER) {
        if (this.priceIds[code] && this.priceIds[code] === priceId) {
          return code as Plan;
        }
      }
    }
    const candidate = (metadataPlan ?? '').trim().toUpperCase();
    if (PAID_PLANS_ORDER.includes(candidate as PaidPlanCode)) {
      return candidate as Plan;
    }
    return null;
  }

  private async handleCheckoutCompleted(
    session: Stripe.Checkout.Session,
  ): Promise<void> {
    const orgId = session.metadata?.organizationId ?? session.client_reference_id;
    const customerId =
      typeof session.customer === 'string'
        ? session.customer
        : session.customer?.id;
    const subscriptionId =
      typeof session.subscription === 'string'
        ? session.subscription
        : session.subscription?.id;

    if (!orgId) {
      this.logger.warn(
        `[Stripe checkout.session.completed] sem organizationId (session=${session.id})`,
      );
      return;
    }

    // Pacote Avulso / Recarga Pré-Paga (mode: 'payment') com idempotência estrita em CreditLedger.stripeSessionId
    if (session.metadata?.checkoutKind === 'CREDIT_PACK') {
      if (session.payment_status !== 'paid') {
        this.logger.log(
          `[Stripe CREDIT_PACK] pagamento ainda não confirmado (status=${session.payment_status}, session=${session.id})`,
        );
        return;
      }

      const rawPackKey = (session.metadata?.packKey ?? '').trim() as CreditPackKey;
      const pack = CREDIT_PACKS_CATALOG[rawPackKey];
      const minutesToCredit =
        Number(session.metadata?.minutesToCredit) || pack?.minutes || 0;
      if (minutesToCredit <= 0) {
        this.logger.warn(
          `[Stripe CREDIT_PACK] minutesToCredit inválido (session=${session.id})`,
        );
        return;
      }

      const validityMonths = pack?.validityMonths ?? 12;
      const candidateExpiry = new Date();
      candidateExpiry.setUTCMonth(
        candidateExpiry.getUTCMonth() + validityMonths,
      );

      await this.prisma.$transaction(async (tx) => {
        const alreadyCredited = await tx.creditLedger.findUnique({
          where: { stripeSessionId: session.id },
          select: { id: true },
        });
        if (alreadyCredited) {
          this.logger.log(
            `[Stripe CREDIT_PACK Duplicado] session=${session.id} já creditada.`,
          );
          return;
        }

        const org = await tx.organization.findUnique({
          where: { id: orgId },
          select: {
            creditMinutesBalance: true,
            creditMinutesExpiresAt: true,
          },
        });
        if (!org) return;

        const nextBalance =
          Math.max(0, org.creditMinutesBalance ?? 0) + minutesToCredit;
        const nextExpiry =
          org.creditMinutesExpiresAt &&
          org.creditMinutesExpiresAt.getTime() > candidateExpiry.getTime()
            ? org.creditMinutesExpiresAt
            : candidateExpiry;

        await tx.organization.update({
          where: { id: orgId },
          data: {
            ...(customerId ? { stripeCustomerId: customerId } : {}),
            creditMinutesBalance: nextBalance,
            creditMinutesExpiresAt: nextExpiry,
          },
        });

        await tx.creditLedger.create({
          data: {
            organizationId: orgId,
            type: CreditLedgerType.PACK_PURCHASE,
            packKey: pack?.key ?? (rawPackKey || null),
            minutesDelta: minutesToCredit,
            balanceAfter: nextBalance,
            amountCentsBrl:
              typeof session.amount_total === 'number'
                ? session.amount_total
                : (pack?.amountCentsBrl ?? null),
            stripeSessionId: session.id,
            description: `Compra ${pack?.name ?? rawPackKey} (+${Math.round(minutesToCredit / 60)}h · validade ${validityMonths} meses)`,
            expiresAt: nextExpiry,
          },
        });
      });
      return;
    }

    const resolvedPlan = this.resolvePlanFromPriceOrMetadata(
      null,
      session.metadata?.targetPlan,
    );

    await this.prisma.organization.update({
      where: { id: orgId },
      data: {
        ...(customerId ? { stripeCustomerId: customerId } : {}),
        ...(subscriptionId ? { stripeSubscriptionId: subscriptionId } : {}),
        ...(resolvedPlan ? { plan: resolvedPlan } : {}),
        subscriptionStatus: SubscriptionStatus.ACTIVE,
        cancelAtPeriodEnd: false,
      },
    });
  }

  private async handleSubscriptionUpserted(
    sub: Stripe.Subscription,
  ): Promise<void> {
    const customerId =
      typeof sub.customer === 'string' ? sub.customer : sub.customer?.id;
    const orgIdFromMeta = sub.metadata?.organizationId;
    const priceId = sub.items?.data?.[0]?.price?.id ?? null;
    const resolvedPlan = this.resolvePlanFromPriceOrMetadata(
      priceId,
      sub.metadata?.targetPlan,
    );
    const { start, end } = extractSubscriptionPeriodDates(sub);

    const where = orgIdFromMeta
      ? { id: orgIdFromMeta }
      : customerId
        ? { stripeCustomerId: customerId }
        : null;
    if (!where) return;

    await this.prisma.organization.updateMany({
      where,
      data: {
        stripeSubscriptionId: sub.id,
        ...(customerId ? { stripeCustomerId: customerId } : {}),
        ...(priceId ? { stripePriceId: priceId } : {}),
        ...(resolvedPlan ? { plan: resolvedPlan } : {}),
        subscriptionStatus: mapStripeSubscriptionStatus(sub.status),
        ...(start ? { currentPeriodStart: start } : {}),
        ...(end ? { currentPeriodEnd: end } : {}),
        cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
      },
    });
  }

  private async handleSubscriptionDeleted(
    sub: Stripe.Subscription,
  ): Promise<void> {
    const customerId =
      typeof sub.customer === 'string' ? sub.customer : sub.customer?.id;
    const orgIdFromMeta = sub.metadata?.organizationId;
    const where = orgIdFromMeta
      ? { id: orgIdFromMeta }
      : customerId
        ? { stripeCustomerId: customerId }
        : { stripeSubscriptionId: sub.id };

    await this.prisma.organization.updateMany({
      where,
      data: {
        subscriptionStatus: SubscriptionStatus.CANCELED,
        cancelAtPeriodEnd: false,
      },
    });
  }

  private async handleInvoicePaymentFailed(
    invoice: Stripe.Invoice,
  ): Promise<void> {
    const customerId =
      typeof invoice.customer === 'string'
        ? invoice.customer
        : invoice.customer?.id;
    if (!customerId) return;

    await this.prisma.organization.updateMany({
      where: { stripeCustomerId: customerId },
      data: {
        subscriptionStatus: SubscriptionStatus.PAST_DUE,
      },
    });
  }

  private async handleInvoicePaymentSucceeded(
    invoice: Stripe.Invoice,
  ): Promise<void> {
    const customerId =
      typeof invoice.customer === 'string'
        ? invoice.customer
        : invoice.customer?.id;
    if (!customerId) return;

    const line = invoice.lines?.data?.[0];
    const start = line?.period?.start ? new Date(line.period.start * 1000) : null;
    const end = line?.period?.end ? new Date(line.period.end * 1000) : null;

    await this.prisma.organization.updateMany({
      where: { stripeCustomerId: customerId },
      data: {
        subscriptionStatus: SubscriptionStatus.ACTIVE,
        ...(start ? { currentPeriodStart: start } : {}),
        ...(end ? { currentPeriodEnd: end } : {}),
      },
    });
  }
}
