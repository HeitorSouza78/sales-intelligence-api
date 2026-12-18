-- AlterTable
ALTER TABLE "legal_cases"
  ADD COLUMN IF NOT EXISTS "isDemo" BOOLEAN NOT NULL DEFAULT false;
