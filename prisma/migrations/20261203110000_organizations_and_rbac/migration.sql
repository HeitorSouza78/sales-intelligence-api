-- Passo 1: Criar tabelas organizations e organization_invites + colunas organizationId nullable
CREATE TABLE "organizations" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "plan" "Plan" NOT NULL DEFAULT 'BASIC',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "organizations_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "organization_invites" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "role" "UserRole" NOT NULL DEFAULT 'SELLER',
    "tokenHash" TEXT NOT NULL,
    "invitedById" UUID NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "acceptedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "organization_invites_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "users" ADD COLUMN "organizationId" UUID;
ALTER TABLE "meetings" ADD COLUMN "organizationId" UUID;
ALTER TABLE "webhook_endpoints" ADD COLUMN "organizationId" UUID;

-- Passo 2: Backfill seguro para registros existentes sem perda de dados
DO $$
DECLARE
    u RECORD;
    v_org_id UUID;
BEGIN
    FOR u IN SELECT "id", "name", "plan" FROM "users" WHERE "organizationId" IS NULL LOOP
        v_org_id := gen_random_uuid();

        INSERT INTO "organizations" ("id", "name", "plan", "createdAt", "updatedAt")
        VALUES (v_org_id, 'Workspace de ' || u."name", u."plan", NOW(), NOW());

        UPDATE "users"
        SET "organizationId" = v_org_id,
            "role" = 'MANAGER'
        WHERE "id" = u."id";
    END LOOP;
END $$;

UPDATE "meetings" m
SET "organizationId" = u."organizationId"
FROM "users" u
WHERE m."userId" = u."id"
  AND m."organizationId" IS NULL;

UPDATE "webhook_endpoints" w
SET "organizationId" = u."organizationId"
FROM "users" u
WHERE w."userId" = u."id"
  AND w."organizationId" IS NULL;

-- Passo 3: Tornar organizationId NOT NULL e adicionar FKs e índices
ALTER TABLE "users" ALTER COLUMN "organizationId" SET NOT NULL;
ALTER TABLE "meetings" ALTER COLUMN "organizationId" SET NOT NULL;
ALTER TABLE "webhook_endpoints" ALTER COLUMN "organizationId" SET NOT NULL;

CREATE UNIQUE INDEX "organization_invites_tokenHash_key" ON "organization_invites"("tokenHash");
CREATE INDEX "organization_invites_organizationId_email_idx" ON "organization_invites"("organizationId", "email");
CREATE INDEX "users_organizationId_idx" ON "users"("organizationId");
CREATE INDEX "meetings_organizationId_createdAt_idx" ON "meetings"("organizationId", "createdAt");
CREATE INDEX "webhook_endpoints_organizationId_isActive_idx" ON "webhook_endpoints"("organizationId", "isActive");

ALTER TABLE "organization_invites" ADD CONSTRAINT "organization_invites_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "organization_invites" ADD CONSTRAINT "organization_invites_invitedById_fkey" FOREIGN KEY ("invitedById") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "users" ADD CONSTRAINT "users_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
