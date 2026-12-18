-- CreateEnum
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'CreditLedgerType') THEN
    CREATE TYPE "CreditLedgerType" AS ENUM ('PACK_PURCHASE', 'USAGE_DEBIT', 'MANUAL_ADJUSTMENT', 'EXPIRATION');
  END IF;
END
$$;

-- AlterTable
ALTER TABLE "organizations"
  ADD COLUMN IF NOT EXISTS "creditMinutesBalance" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "creditMinutesExpiresAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE IF NOT EXISTS "credit_ledgers" (
  "id" UUID NOT NULL,
  "organizationId" UUID NOT NULL,
  "type" "CreditLedgerType" NOT NULL,
  "packKey" TEXT,
  "minutesDelta" INTEGER NOT NULL,
  "balanceAfter" INTEGER NOT NULL,
  "amountCentsBrl" INTEGER,
  "stripeSessionId" TEXT,
  "meetingId" TEXT,
  "description" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "credit_ledgers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "credit_ledgers_stripeSessionId_key"
  ON "credit_ledgers"("stripeSessionId");

CREATE INDEX IF NOT EXISTS "credit_ledgers_organizationId_createdAt_idx"
  ON "credit_ledgers"("organizationId", "createdAt");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'credit_ledgers_organizationId_fkey') THEN
    ALTER TABLE "credit_ledgers"
      ADD CONSTRAINT "credit_ledgers_organizationId_fkey"
      FOREIGN KEY ("organizationId") REFERENCES "organizations"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END
$$;
