-- AlterTable: Fase 11 — Motor Comercial V2 (colunas opcionais JSONB sem quebra)
ALTER TABLE "meetings"
  ADD COLUMN IF NOT EXISTS "talkMetrics" JSONB,
  ADD COLUMN IF NOT EXISTS "dealHealth" JSONB,
  ADD COLUMN IF NOT EXISTS "coachingRewrites" JSONB,
  ADD COLUMN IF NOT EXISTS "handoffAudit" JSONB,
  ADD COLUMN IF NOT EXISTS "whatsappKit" JSONB;
