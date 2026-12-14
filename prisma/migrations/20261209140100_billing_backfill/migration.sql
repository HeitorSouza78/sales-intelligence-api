-- Fase 13 (Parte 2): Backfill seguro das contas existentes (sem travar produção/QA)
UPDATE "organizations"
SET "plan" = 'SCALE', "subscriptionStatus" = 'ACTIVE'
WHERE "plan" = 'ENTERPRISE';

UPDATE "organizations"
SET "plan" = 'GROWTH', "subscriptionStatus" = 'ACTIVE'
WHERE "plan" = 'BASIC';

ALTER TABLE "organizations"
  ALTER COLUMN "plan" SET DEFAULT 'TRIAL';

UPDATE "users" u
SET "plan" = o."plan"
FROM "organizations" o
WHERE u."organizationId" = o."id" AND u."plan" IN ('BASIC', 'ENTERPRISE');

-- Backfill seguro de canonicalEmail (evita conflito em eventuais aliases legados)
UPDATE "users" u
SET "canonicalEmail" = lower(trim(u."email"))
WHERE u."canonicalEmail" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "users" u2
    WHERE u2."canonicalEmail" = lower(trim(u."email"))
  );
