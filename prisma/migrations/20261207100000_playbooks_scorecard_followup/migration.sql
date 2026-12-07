-- CreateTable
CREATE TABLE "playbooks" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "methodology" TEXT NOT NULL DEFAULT 'CUSTOM',
    "description" TEXT,
    "criteria" JSONB NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "playbooks_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "meetings"
ADD COLUMN "playbookId" UUID,
ADD COLUMN "scorecardResults" JSONB,
ADD COLUMN "followUpEmail" JSONB;

-- CreateIndex
CREATE INDEX "playbooks_organizationId_isActive_idx" ON "playbooks"("organizationId", "isActive");
CREATE INDEX "meetings_playbookId_idx" ON "meetings"("playbookId");

-- AddForeignKey
ALTER TABLE "playbooks" ADD CONSTRAINT "playbooks_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_playbookId_fkey" FOREIGN KEY ("playbookId") REFERENCES "playbooks"("id") ON DELETE SET NULL ON UPDATE CASCADE;
