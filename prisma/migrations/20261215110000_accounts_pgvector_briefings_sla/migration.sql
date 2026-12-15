-- Enable pgvector extension (Supabase PostgreSQL)
CREATE EXTENSION IF NOT EXISTS vector;

-- CreateTable: prospect_accounts
CREATE TABLE "prospect_accounts" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "domain" TEXT,
    "primaryContactEmail" TEXT,
    "participantEmails" JSONB NOT NULL DEFAULT '[]',
    "crmDealId" TEXT,
    "crmDealTitle" TEXT,
    "lastMeetingAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "prospect_accounts_pkey" PRIMARY KEY ("id")
);

-- AlterTable: meetings
ALTER TABLE "meetings"
  ADD COLUMN "prospectAccountId" UUID,
  ADD COLUMN "isDemo" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "analyzedAt" TIMESTAMP(3);

-- CreateTable: meeting_transcript_chunks
CREATE TABLE "meeting_transcript_chunks" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "prospectAccountId" UUID,
    "meetingId" UUID NOT NULL,
    "segmentStartId" TEXT,
    "segmentEndId" TEXT,
    "startSeconds" INTEGER NOT NULL DEFAULT 0,
    "content" TEXT NOT NULL,
    "embedding" vector(1024),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meeting_transcript_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateTable: pre_call_briefings
CREATE TABLE "pre_call_briefings" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "prospectAccountId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "calendarEventId" TEXT,
    "scheduledFor" TIMESTAMP(3),
    "summary" JSONB NOT NULL,
    "dispatchedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pre_call_briefings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "prospect_accounts_organizationId_domain_idx" ON "prospect_accounts"("organizationId", "domain");
CREATE INDEX "prospect_accounts_organizationId_lastMeetingAt_idx" ON "prospect_accounts"("organizationId", "lastMeetingAt");
CREATE INDEX "meetings_prospectAccountId_idx" ON "meetings"("prospectAccountId");
CREATE INDEX "meeting_transcript_chunks_organizationId_prospectAccountId_idx" ON "meeting_transcript_chunks"("organizationId", "prospectAccountId");
CREATE INDEX "meeting_transcript_chunks_meetingId_idx" ON "meeting_transcript_chunks"("meetingId");
CREATE UNIQUE INDEX "pre_call_briefings_organizationId_calendarEventId_key" ON "pre_call_briefings"("organizationId", "calendarEventId");
CREATE INDEX "pre_call_briefings_organizationId_prospectAccountId_createdAt_idx" ON "pre_call_briefings"("organizationId", "prospectAccountId", "createdAt");

-- AddForeignKey
ALTER TABLE "prospect_accounts" ADD CONSTRAINT "prospect_accounts_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_prospectAccountId_fkey" FOREIGN KEY ("prospectAccountId") REFERENCES "prospect_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "meeting_transcript_chunks" ADD CONSTRAINT "meeting_transcript_chunks_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "meeting_transcript_chunks" ADD CONSTRAINT "meeting_transcript_chunks_prospectAccountId_fkey" FOREIGN KEY ("prospectAccountId") REFERENCES "prospect_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "meeting_transcript_chunks" ADD CONSTRAINT "meeting_transcript_chunks_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "pre_call_briefings" ADD CONSTRAINT "pre_call_briefings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "pre_call_briefings" ADD CONSTRAINT "pre_call_briefings_prospectAccountId_fkey" FOREIGN KEY ("prospectAccountId") REFERENCES "prospect_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
