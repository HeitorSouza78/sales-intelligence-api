-- CreateEnum
CREATE TYPE "CrmProvider" AS ENUM ('PIPEDRIVE', 'RD_STATION', 'MOCK');

-- CreateEnum
CREATE TYPE "CrmConnectionStatus" AS ENUM ('CONNECTED', 'ERROR', 'DISCONNECTED');

-- CreateEnum
CREATE TYPE "ProposedActionType" AS ENUM ('CRM_CREATE_NOTE', 'CRM_CREATE_TASK', 'CRM_UPDATE_DEAL', 'FOLLOWUP_EMAIL_DRAFT', 'NEXT_MEETING_TASK');

-- CreateEnum
CREATE TYPE "ProposedActionStatus" AS ENUM ('PROPOSED', 'APPROVED', 'EXECUTING', 'EXECUTED', 'FAILED', 'REJECTED', 'UNDONE');

-- CreateTable
CREATE TABLE "crm_connections" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "provider" "CrmProvider" NOT NULL,
    "status" "CrmConnectionStatus" NOT NULL DEFAULT 'CONNECTED',
    "accountLabel" TEXT,
    "apiDomain" TEXT,
    "accessTokenEncrypted" TEXT,
    "refreshTokenEncrypted" TEXT,
    "tokenExpiresAt" TIMESTAMP(3),
    "fieldMapping" JSONB,
    "dryRun" BOOLEAN NOT NULL DEFAULT false,
    "lastSyncedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "crm_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "proposed_actions" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "meetingId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "crmConnectionId" UUID,
    "type" "ProposedActionType" NOT NULL,
    "status" "ProposedActionStatus" NOT NULL DEFAULT 'PROPOSED',
    "isReversible" BOOLEAN NOT NULL DEFAULT true,
    "title" TEXT NOT NULL,
    "rationale" TEXT,
    "targetDealId" TEXT,
    "targetDealTitle" TEXT,
    "payload" JSONB NOT NULL,
    "previousState" JSONB,
    "externalResourceId" TEXT,
    "executedInDryRun" BOOLEAN NOT NULL DEFAULT false,
    "idempotencyKey" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "nextAttemptAt" TIMESTAMP(3),
    "lastError" TEXT,
    "approvedByUserId" UUID,
    "approvedViaToken" BOOLEAN NOT NULL DEFAULT false,
    "approvedAt" TIMESTAMP(3),
    "executedAt" TIMESTAMP(3),
    "undoneAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "proposed_actions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "action_approval_tokens" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "meetingId" UUID NOT NULL,
    "createdByUserId" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "action_approval_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "action_audit_logs" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "actionId" UUID NOT NULL,
    "fromStatus" "ProposedActionStatus",
    "toStatus" "ProposedActionStatus" NOT NULL,
    "actorType" TEXT NOT NULL,
    "actorId" TEXT,
    "actorIp" TEXT,
    "actorUserAgent" TEXT,
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "action_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "crm_connections_organizationId_provider_key" ON "crm_connections"("organizationId", "provider");

-- CreateIndex
CREATE INDEX "crm_connections_organizationId_status_idx" ON "crm_connections"("organizationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "proposed_actions_idempotencyKey_key" ON "proposed_actions"("idempotencyKey");

-- CreateIndex
CREATE INDEX "proposed_actions_organizationId_status_nextAttemptAt_idx" ON "proposed_actions"("organizationId", "status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "proposed_actions_meetingId_status_idx" ON "proposed_actions"("meetingId", "status");

-- CreateIndex
CREATE INDEX "proposed_actions_organizationId_userId_createdAt_idx" ON "proposed_actions"("organizationId", "userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "action_approval_tokens_tokenHash_key" ON "action_approval_tokens"("tokenHash");

-- CreateIndex
CREATE INDEX "action_approval_tokens_meetingId_expiresAt_idx" ON "action_approval_tokens"("meetingId", "expiresAt");

-- CreateIndex
CREATE INDEX "action_audit_logs_actionId_createdAt_idx" ON "action_audit_logs"("actionId", "createdAt");

-- AddForeignKey
ALTER TABLE "crm_connections" ADD CONSTRAINT "crm_connections_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "proposed_actions" ADD CONSTRAINT "proposed_actions_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "proposed_actions" ADD CONSTRAINT "proposed_actions_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "proposed_actions" ADD CONSTRAINT "proposed_actions_crmConnectionId_fkey" FOREIGN KEY ("crmConnectionId") REFERENCES "crm_connections"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "action_approval_tokens" ADD CONSTRAINT "action_approval_tokens_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "action_approval_tokens" ADD CONSTRAINT "action_approval_tokens_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "action_audit_logs" ADD CONSTRAINT "action_audit_logs_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "action_audit_logs" ADD CONSTRAINT "action_audit_logs_actionId_fkey" FOREIGN KEY ("actionId") REFERENCES "proposed_actions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
