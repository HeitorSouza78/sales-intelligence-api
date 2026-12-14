-- Fase 13 (Parte 1): Novos valores no enum Plan + SubscriptionStatus + colunas Billing + StripeWebhookEvent
ALTER TYPE "Plan" ADD VALUE IF NOT EXISTS 'TRIAL';
ALTER TYPE "Plan" ADD VALUE IF NOT EXISTS 'SOLO';
ALTER TYPE "Plan" ADD VALUE IF NOT EXISTS 'STARTER';
ALTER TYPE "Plan" ADD VALUE IF NOT EXISTS 'GROWTH';
ALTER TYPE "Plan" ADD VALUE IF NOT EXISTS 'SCALE';

DO $$ BEGIN
  CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIALING', 'ACTIVE', 'PAST_DUE', 'CANCELED', 'EXPIRED');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

ALTER TABLE "organizations"
  ADD COLUMN IF NOT EXISTS "subscriptionStatus" "SubscriptionStatus" NOT NULL DEFAULT 'TRIALING',
  ADD COLUMN IF NOT EXISTS "trialEndsAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "stripeCustomerId" TEXT,
  ADD COLUMN IF NOT EXISTS "stripeSubscriptionId" TEXT,
  ADD COLUMN IF NOT EXISTS "stripePriceId" TEXT,
  ADD COLUMN IF NOT EXISTS "currentPeriodStart" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "currentPeriodEnd" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS "organizations_stripeCustomerId_key" ON "organizations"("stripeCustomerId");
CREATE UNIQUE INDEX IF NOT EXISTS "organizations_stripeSubscriptionId_key" ON "organizations"("stripeSubscriptionId");

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "canonicalEmail" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "users_canonicalEmail_key" ON "users"("canonicalEmail");

ALTER TABLE "meetings"
  ADD COLUMN IF NOT EXISTS "billedMinutes" INTEGER;

CREATE TABLE IF NOT EXISTS "stripe_webhook_events" (
  "id" UUID NOT NULL,
  "stripeEventId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "stripe_webhook_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "stripe_webhook_events_stripeEventId_key" ON "stripe_webhook_events"("stripeEventId");
