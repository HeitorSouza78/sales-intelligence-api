-- AlterEnum
ALTER TYPE "MeetingSource" ADD VALUE IF NOT EXISTS 'AUDIO_UPLOAD';
ALTER TYPE "MeetingSource" ADD VALUE IF NOT EXISTS 'WHATSAPP_AUDIO';
ALTER TYPE "MeetingSource" ADD VALUE IF NOT EXISTS 'PHONE_CALL_AUDIO';

-- CreateEnum
CREATE TYPE "MediaType" AS ENUM ('VIDEO', 'AUDIO');

-- AlterTable
ALTER TABLE "meetings"
  ADD COLUMN "mediaType" "MediaType" NOT NULL DEFAULT 'VIDEO',
  ADD COLUMN "mediaMimeType" TEXT,
  ADD COLUMN "mediaS3Key" TEXT,
  ADD COLUMN "consentDisclosureMode" TEXT;
