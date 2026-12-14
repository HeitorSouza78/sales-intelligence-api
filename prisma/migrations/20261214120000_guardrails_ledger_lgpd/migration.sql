-- Fase 14: UsageLedger, Kill-Switch Financeiro e Campos LGPD
DO $$ BEGIN
  CREATE TYPE "UsageEventType" AS ENUM ('MEETING_ANALYSIS', 'FOLLOWUP_EMAIL', 'ROLEPLAY_TURN', 'ROLEPLAY_FINISH');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

ALTER TABLE "organizations"
  ADD COLUMN IF NOT EXISTS "monthlyCostCapBrlCents" INTEGER,
  ADD COLUMN IF NOT EXISTS "processingPaused" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "processingPausedReason" TEXT,
  ADD COLUMN IF NOT EXISTS "retentionDays" INTEGER NOT NULL DEFAULT 90,
  ADD COLUMN IF NOT EXISTS "recordingConsentPolicyAcceptedAt" TIMESTAMP(3);

ALTER TABLE "meetings"
  ADD COLUMN IF NOT EXISTS "recordingConsentConfirmed" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "recordingConsentConfirmedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "aiTelemetry" JSONB;

CREATE TABLE IF NOT EXISTS "usage_ledger" (
  "id" UUID NOT NULL,
  "organizationId" UUID NOT NULL,
  "meetingId" UUID,
  "roleplaySessionId" UUID,
  "eventType" "UsageEventType" NOT NULL,
  "modelId" TEXT,
  "audioSeconds" INTEGER NOT NULL DEFAULT 0,
  "inputTokens" INTEGER NOT NULL DEFAULT 0,
  "outputTokens" INTEGER NOT NULL DEFAULT 0,
  "estimatedCostUsdCents" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "estimatedCostBrlCents" INTEGER NOT NULL DEFAULT 0,
  "stageTimingsMs" JSONB,
  "discardedPromisesCount" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "usage_ledger_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "usage_ledger_organizationId_createdAt_idx" ON "usage_ledger"("organizationId", "createdAt");
CREATE INDEX IF NOT EXISTS "usage_ledger_meetingId_idx" ON "usage_ledger"("meetingId");

ALTER TABLE "usage_ledger" ADD CONSTRAINT "usage_ledger_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "usage_ledger" ADD CONSTRAINT "usage_ledger_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "meetings"("id") ON DELETE SET NULL ON UPDATE CASCADE;
