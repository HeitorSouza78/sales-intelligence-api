-- Fase 10D: Outbound Webhooks Transactional Outbox (evolução segura de webhook_deliveries sem perda de dados)

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'WebhookDeliveryStatus') THEN
    CREATE TYPE "WebhookDeliveryStatus" AS ENUM ('PENDING', 'PROCESSING', 'DELIVERED', 'RETRYING', 'DEAD_LETTER');
  END IF;
END
$$;

ALTER TABLE "webhook_deliveries"
  ADD COLUMN IF NOT EXISTS "organizationId" UUID,
  ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT,
  ADD COLUMN IF NOT EXISTS "payload" JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "status" "WebhookDeliveryStatus" NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS "attemptCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "maxAttempts" INTEGER NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN IF NOT EXISTS "lockedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "deliveredAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "webhook_deliveries"
  ALTER COLUMN "success" SET DEFAULT false,
  ALTER COLUMN "durationMs" SET DEFAULT 0;

-- Backfill seguro de registros históricos já existentes em webhook_deliveries
UPDATE "webhook_deliveries" wd
SET
  "organizationId" = we."organizationId",
  "status" = CASE
    WHEN wd."success" = true THEN 'DELIVERED'::"WebhookDeliveryStatus"
    ELSE 'DEAD_LETTER'::"WebhookDeliveryStatus"
  END,
  "attemptCount" = GREATEST(wd."attemptCount", 1),
  "deliveredAt" = CASE WHEN wd."success" = true THEN wd."createdAt" ELSE NULL END,
  "updatedAt" = wd."createdAt"
FROM "webhook_endpoints" we
WHERE wd."webhookId" = we."id"
  AND wd."organizationId" IS NULL;

-- Garante integridade caso exista algum meetingId órfão antes de criar a FK
UPDATE "webhook_deliveries" wd
SET "meetingId" = NULL
WHERE wd."meetingId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "meetings" m WHERE m."id" = wd."meetingId");

ALTER TABLE "webhook_deliveries"
  ALTER COLUMN "organizationId" SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'webhook_deliveries_organizationId_fkey'
  ) THEN
    ALTER TABLE "webhook_deliveries"
      ADD CONSTRAINT "webhook_deliveries_organizationId_fkey"
      FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'webhook_deliveries_meetingId_fkey'
  ) THEN
    ALTER TABLE "webhook_deliveries"
      ADD CONSTRAINT "webhook_deliveries_meetingId_fkey"
      FOREIGN KEY ("meetingId") REFERENCES "meetings"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS "webhook_deliveries_idempotencyKey_key"
  ON "webhook_deliveries"("idempotencyKey");

CREATE INDEX IF NOT EXISTS "webhook_deliveries_status_nextAttemptAt_idx"
  ON "webhook_deliveries"("status", "nextAttemptAt");

CREATE INDEX IF NOT EXISTS "webhook_deliveries_organizationId_createdAt_idx"
  ON "webhook_deliveries"("organizationId", "createdAt");
