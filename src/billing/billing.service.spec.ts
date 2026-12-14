import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Plan, Prisma, SubscriptionStatus, UserRole } from '@prisma/client';
import type Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { BillingService } from './billing.service.js';
import type { QuotaService } from './quota.service.js';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const MANAGER: AuthenticatedUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'gestor@acme.com',
  role: UserRole.MANAGER,
  plan: Plan.TRIAL,
  organizationId: ORG_ID,
};

function createBillingService(options?: {
  withStripe?: boolean;
  withPrices?: boolean;
}) {
  const orgFindUniqueMock = vi.fn().mockResolvedValue({
    id: ORG_ID,
    name: 'Acme Sales',
    stripeCustomerId: null,
  });
  const orgUpdateMock = vi.fn().mockResolvedValue({});
  const orgUpdateManyMock = vi.fn().mockResolvedValue({ count: 1 });
  const webhookEventCreateMock = vi.fn().mockResolvedValue({ id: 'evt-row-1' });

  const prisma = {
    organization: {
      findUnique: orgFindUniqueMock,
      update: orgUpdateMock,
      updateMany: orgUpdateManyMock,
    },
    stripeWebhookEvent: {
      create: webhookEventCreateMock,
    },
  } as unknown as PrismaService;

  const quotaService = {
    getOrganizationUsage: vi.fn(),
  } as unknown as QuotaService;

  const envMap: Record<string, string> = {
    FRONTEND_URL: 'https://sales-intelligence-web-delta.vercel.app',
    ...(options?.withStripe
      ? {
          STRIPE_SECRET_KEY: 'sk_test_mock',
          STRIPE_WEBHOOK_SECRET: 'whsec_test_mock',
        }
      : {}),
    ...(options?.withPrices
      ? {
          STRIPE_PRICE_SOLO: 'price_solo',
          STRIPE_PRICE_STARTER: 'price_starter',
          STRIPE_PRICE_GROWTH: 'price_growth',
          STRIPE_PRICE_SCALE: 'price_scale',
        }
      : {}),
  };

  const config = {
    get: vi.fn((key: string) => envMap[key]),
  } as unknown as ConfigService;

  const customersCreateMock = vi.fn().mockResolvedValue({ id: 'cus_123' });
  const checkoutCreateMock = vi
    .fn()
    .mockResolvedValue({ url: 'https://checkout.stripe.com/c/pay/cs_test_1' });
  const portalCreateMock = vi
    .fn()
    .mockResolvedValue({ url: 'https://billing.stripe.com/p/session/bps_1' });
  const constructEventMock = vi.fn();

  const stripeMock = options?.withStripe
    ? ({
        customers: { create: customersCreateMock },
        checkout: { sessions: { create: checkoutCreateMock } },
        billingPortal: { sessions: { create: portalCreateMock } },
        webhooks: { constructEvent: constructEventMock },
      } as unknown as Stripe)
    : undefined;

  const service = new BillingService(prisma, quotaService, config, stripeMock);

  return {
    service,
    orgFindUniqueMock,
    orgUpdateMock,
    orgUpdateManyMock,
    webhookEventCreateMock,
    customersCreateMock,
    checkoutCreateMock,
    portalCreateMock,
    constructEventMock,
  };
}

describe('BillingService (Stripe Checkout, Portal e Webhooks)', () => {
  it('retorna 503 claro quando STRIPE_SECRET_KEY não está configurada', async () => {
    const { service } = createBillingService({ withStripe: false });

    await expect(
      service.createCheckoutSession(MANAGER, 'GROWTH'),
    ).rejects.toThrow(ServiceUnavailableException);
    await expect(service.createPortalSession(MANAGER)).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it('cria Checkout Session (criando customer) e Portal Session com SDK mockado', async () => {
    const {
      service,
      orgFindUniqueMock,
      orgUpdateMock,
      customersCreateMock,
      checkoutCreateMock,
      portalCreateMock,
    } = createBillingService({ withStripe: true, withPrices: true });

    const checkout = await service.createCheckoutSession(MANAGER, 'GROWTH');
    expect(checkout.url).toContain('checkout.stripe.com');
    expect(customersCreateMock).toHaveBeenCalledTimes(1);
    expect(orgUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: ORG_ID },
        data: { stripeCustomerId: 'cus_123' },
      }),
    );
    expect(checkoutCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'subscription',
        customer: 'cus_123',
        line_items: [{ price: 'price_growth', quantity: 1 }],
      }),
    );

    orgFindUniqueMock.mockResolvedValueOnce({ stripeCustomerId: 'cus_123' });
    const portal = await service.createPortalSession(MANAGER);
    expect(portal.url).toContain('billing.stripe.com');
    expect(portalCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({ customer: 'cus_123' }),
    );
  });

  it('rejeita webhook com assinatura inválida (400), processa eventos e garante idempotência em duplicados', async () => {
    const {
      service,
      constructEventMock,
      orgUpdateMock,
      orgUpdateManyMock,
      webhookEventCreateMock,
    } = createBillingService({ withStripe: true, withPrices: true });

    // 1) Assinatura inválida -> 400
    constructEventMock.mockImplementationOnce(() => {
      throw new Error('Invalid signature');
    });
    await expect(
      service.handleStripeWebhook(Buffer.from('{}'), 't=1,v1=bad'),
    ).rejects.toThrow(BadRequestException);

    // 2) checkout.session.completed -> ativa plano GROWTH
    constructEventMock.mockReturnValueOnce({
      id: 'evt_checkout_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_1',
          customer: 'cus_123',
          subscription: 'sub_123',
          client_reference_id: ORG_ID,
          metadata: { organizationId: ORG_ID, targetPlan: 'GROWTH' },
        },
      },
    });
    const r1 = await service.handleStripeWebhook(Buffer.from('{}'), 'sig_ok');
    expect(r1).toEqual({ received: true });
    expect(orgUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: ORG_ID },
        data: expect.objectContaining({
          plan: Plan.GROWTH,
          subscriptionStatus: SubscriptionStatus.ACTIVE,
        }),
      }),
    );

    // 3) Evento duplicado (P2002) -> retorna duplicate: true sem reprocessar
    const p2002 = new Prisma.PrismaClientKnownRequestError('Unique', {
      code: 'P2002',
      clientVersion: '7.0.0',
    });
    constructEventMock.mockReturnValueOnce({
      id: 'evt_checkout_1',
      type: 'checkout.session.completed',
      data: { object: {} },
    });
    webhookEventCreateMock.mockRejectedValueOnce(p2002);
    const dup = await service.handleStripeWebhook(Buffer.from('{}'), 'sig_ok');
    expect(dup).toEqual({ received: true, duplicate: true });

    // 4) customer.subscription.updated -> atualiza plano SCALE e janela
    constructEventMock.mockReturnValueOnce({
      id: 'evt_sub_upd_1',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_123',
          customer: 'cus_123',
          status: 'active',
          cancel_at_period_end: false,
          current_period_start: 1700000000,
          current_period_end: 1702592000,
          metadata: { organizationId: ORG_ID },
          items: { data: [{ price: { id: 'price_scale' } }] },
        },
      },
    });
    await service.handleStripeWebhook(Buffer.from('{}'), 'sig_ok');
    expect(orgUpdateManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          plan: Plan.SCALE,
          subscriptionStatus: SubscriptionStatus.ACTIVE,
        }),
      }),
    );

    // 5) invoice.payment_failed -> marca PAST_DUE
    constructEventMock.mockReturnValueOnce({
      id: 'evt_inv_fail_1',
      type: 'invoice.payment_failed',
      data: { object: { customer: 'cus_123' } },
    });
    await service.handleStripeWebhook(Buffer.from('{}'), 'sig_ok');
    expect(orgUpdateManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { stripeCustomerId: 'cus_123' },
        data: { subscriptionStatus: SubscriptionStatus.PAST_DUE },
      }),
    );
  });
});
