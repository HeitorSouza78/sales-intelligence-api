-- Fase 10: Captura Automática de Reuniões (MeetingSource, BotStatus, CalendarConnection)

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'MeetingSource') THEN
    CREATE TYPE "MeetingSource" AS ENUM ('MANUAL_UPLOAD', 'BOT_MEET', 'BOT_ZOOM', 'BOT_TEAMS', 'EXTERNAL_URL');
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'BotStatus') THEN
    CREATE TYPE "BotStatus" AS ENUM ('SCHEDULED', 'JOINING', 'IN_CALL', 'PROCESSING_RECORDING', 'COMPLETED', 'FAILED');
  END IF;
END
$$;

ALTER TABLE "meetings"
  ADD COLUMN IF NOT EXISTS "source" "MeetingSource" NOT NULL DEFAULT 'MANUAL_UPLOAD',
  ADD COLUMN IF NOT EXISTS "externalMeetingUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "externalBotId" TEXT,
  ADD COLUMN IF NOT EXISTS "botStatus" "BotStatus";

CREATE UNIQUE INDEX IF NOT EXISTS "meetings_externalBotId_key" ON "meetings"("externalBotId");

CREATE TABLE IF NOT EXISTS "calendar_connections" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "userId" UUID NOT NULL,
  "organizationId" UUID NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'GOOGLE',
  "email" TEXT NOT NULL,
  "accessTokenEnc" TEXT NOT NULL,
  "refreshTokenEnc" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "autoJoinMode" TEXT NOT NULL DEFAULT 'EXTERNAL_ONLY',
  "defaultPlaybookId" UUID,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "lastSyncedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "calendar_connections_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "calendar_connections_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "calendar_connections_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "calendar_connections_userId_key" ON "calendar_connections"("userId");
CREATE INDEX IF NOT EXISTS "calendar_connections_organizationId_isActive_idx" ON "calendar_connections"("organizationId", "isActive");
