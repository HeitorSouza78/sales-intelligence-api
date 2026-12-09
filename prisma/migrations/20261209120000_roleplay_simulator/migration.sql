-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "RoleplayStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED', 'ABANDONED');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "RoleplayDifficulty" AS ENUM ('REALISTIC', 'HARD');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "roleplay_sessions" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "meetingId" UUID,
    "playbookId" UUID,
    "title" TEXT NOT NULL,
    "difficulty" "RoleplayDifficulty" NOT NULL DEFAULT 'REALISTIC',
    "scenarioContext" JSONB NOT NULL,
    "messages" JSONB NOT NULL DEFAULT '[]',
    "status" "RoleplayStatus" NOT NULL DEFAULT 'IN_PROGRESS',
    "turnCount" INTEGER NOT NULL DEFAULT 0,
    "maxTurns" INTEGER NOT NULL DEFAULT 8,
    "finalScore" INTEGER,
    "evaluation" JSONB,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "roleplay_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "roleplay_sessions_organizationId_userId_createdAt_idx" ON "roleplay_sessions"("organizationId", "userId", "createdAt");
CREATE INDEX IF NOT EXISTS "roleplay_sessions_organizationId_status_idx" ON "roleplay_sessions"("organizationId", "status");
CREATE INDEX IF NOT EXISTS "roleplay_sessions_meetingId_idx" ON "roleplay_sessions"("meetingId");

-- AddForeignKey
ALTER TABLE "roleplay_sessions" ADD CONSTRAINT "roleplay_sessions_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "roleplay_sessions" ADD CONSTRAINT "roleplay_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "roleplay_sessions" ADD CONSTRAINT "roleplay_sessions_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "meetings"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "roleplay_sessions" ADD CONSTRAINT "roleplay_sessions_playbookId_fkey" FOREIGN KEY ("playbookId") REFERENCES "playbooks"("id") ON DELETE SET NULL ON UPDATE CASCADE;
