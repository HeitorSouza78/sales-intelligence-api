-- Fase 9: Transcrição sincronizada, Objeções estruturadas e Timestamps clicáveis (100% aditiva / nullable)

ALTER TABLE "meetings"
  ADD COLUMN IF NOT EXISTS "transcriptSegments" JSONB,
  ADD COLUMN IF NOT EXISTS "objections" JSONB;

ALTER TABLE "action_items"
  ADD COLUMN IF NOT EXISTS "timestampSeconds" INTEGER;
