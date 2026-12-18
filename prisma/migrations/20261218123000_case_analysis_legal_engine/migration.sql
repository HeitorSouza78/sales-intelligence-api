-- AlterEnum
ALTER TYPE "UsageEventType" ADD VALUE IF NOT EXISTS 'CASE_CROSS_ANALYSIS';
ALTER TYPE "CaseAuditAction" ADD VALUE IF NOT EXISTS 'RUN_CROSS_ANALYSIS';
ALTER TYPE "CaseAuditAction" ADD VALUE IF NOT EXISTS 'VERIFY_FINDING';

-- CreateEnum
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'CaseAnalysisStatus') THEN
    CREATE TYPE "CaseAnalysisStatus" AS ENUM ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED');
  END IF;
END
$$;

-- AlterTable
ALTER TABLE "meetings"
  ADD COLUMN IF NOT EXISTS "proceduralIncidents" JSONB;

-- CreateTable
CREATE TABLE IF NOT EXISTS "case_analyses" (
  "id" UUID NOT NULL,
  "organizationId" UUID NOT NULL,
  "caseId" UUID NOT NULL,
  "createdByUserId" UUID NOT NULL,
  "status" "CaseAnalysisStatus" NOT NULL DEFAULT 'PENDING',
  "modelId" TEXT,
  "selectedTheses" JSONB NOT NULL DEFAULT '[]',
  "customPoints" TEXT,
  "result" JSONB,
  "findingReviews" JSONB NOT NULL DEFAULT '{}',
  "discardedUnanchoredCount" INTEGER NOT NULL DEFAULT 0,
  "inputTokens" INTEGER,
  "outputTokens" INTEGER,
  "durationMs" INTEGER,
  "errorMessage" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "case_analyses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "case_analyses_organizationId_caseId_createdAt_idx"
  ON "case_analyses"("organizationId", "caseId", "createdAt");

CREATE INDEX IF NOT EXISTS "case_analyses_caseId_status_idx"
  ON "case_analyses"("caseId", "status");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'case_analyses_organizationId_fkey') THEN
    ALTER TABLE "case_analyses"
      ADD CONSTRAINT "case_analyses_organizationId_fkey"
      FOREIGN KEY ("organizationId") REFERENCES "organizations"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'case_analyses_caseId_fkey') THEN
    ALTER TABLE "case_analyses"
      ADD CONSTRAINT "case_analyses_caseId_fkey"
      FOREIGN KEY ("caseId") REFERENCES "legal_cases"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END
$$;
