-- AlterEnum
ALTER TYPE "UsageEventType" ADD VALUE IF NOT EXISTS 'CASE_DOCUMENT_EXTRACTION';

-- CreateEnums
CREATE TYPE "LegalArea" AS ENUM ('TRABALHISTA', 'CIVEL', 'OUTRO');
CREATE TYPE "CourtCode" AS ENUM ('TRT_2', 'TRT_15', 'TJSP', 'OUTRO_TRT', 'OUTRO_TJ', 'OUTRO');
CREATE TYPE "CasePartySide" AS ENUM ('AUTOR', 'REU');
CREATE TYPE "MediaRetentionPolicy" AS ENUM ('IMMEDIATE_AFTER_TRANSCRIPT', 'HOURS_24', 'DAYS_7', 'DAYS_30', 'DAYS_90');
CREATE TYPE "CaseMemberRole" AS ENUM ('OWNER', 'COLLABORATOR', 'VIEWER');
CREATE TYPE "CaseDocumentType" AS ENUM ('PETICAO_INICIAL', 'CONTESTACAO', 'DECISAO_SANEAMENTO', 'REPLICA', 'ATA_AUDIENCIA', 'OUTRO');
CREATE TYPE "CaseDocumentStatus" AS ENUM ('PENDING_UPLOAD', 'EXTRACTING', 'READY', 'NEEDS_OCR', 'FAILED');
CREATE TYPE "CaseAuditAction" AS ENUM (
  'CREATE_CASE', 'UPDATE_CASE', 'DELETE_CASE', 'VIEW_CASE', 'CHANGE_SECURITY',
  'ADD_MEMBER', 'REMOVE_MEMBER', 'UPLOAD_DOCUMENT', 'DOWNLOAD_DOCUMENT', 'DELETE_DOCUMENT',
  'UPLOAD_HEARING', 'PLAY_MEDIA', 'PURGE_MEDIA', 'DELETE_HEARING', 'EXPORT_DOCX'
);

-- CreateTable: legal_cases
CREATE TABLE "legal_cases" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "createdByUserId" UUID NOT NULL,
    "cnjNumber" TEXT,
    "title" TEXT NOT NULL,
    "area" "LegalArea" NOT NULL DEFAULT 'TRABALHISTA',
    "court" "CourtCode" NOT NULL DEFAULT 'TRT_15',
    "representingSide" "CasePartySide" NOT NULL DEFAULT 'AUTOR',
    "opposingPartyName" TEXT,
    "clientPartyName" TEXT,
    "notes" TEXT,
    "isSecretJustice" BOOLEAN NOT NULL DEFAULT false,
    "mediaRetentionPolicy" "MediaRetentionPolicy" NOT NULL DEFAULT 'DAYS_90',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "legal_cases_pkey" PRIMARY KEY ("id")
);

-- CreateTable: case_members
CREATE TABLE "case_members" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "role" "CaseMemberRole" NOT NULL DEFAULT 'COLLABORATOR',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "case_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable: case_documents
CREATE TABLE "case_documents" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "uploadedByUserId" UUID NOT NULL,
    "docType" "CaseDocumentType" NOT NULL,
    "title" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "s3Key" TEXT NOT NULL,
    "fileSizeBytes" INTEGER,
    "mimeType" TEXT NOT NULL DEFAULT 'application/pdf',
    "status" "CaseDocumentStatus" NOT NULL DEFAULT 'PENDING_UPLOAD',
    "pageCount" INTEGER,
    "extractedText" TEXT,
    "structuredClaims" JSONB,
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "case_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable: case_document_chunks
CREATE TABLE "case_document_chunks" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "pageNumber" INTEGER NOT NULL,
    "chunkIndex" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "embedding" vector(1024),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "case_document_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateTable: case_audit_logs
CREATE TABLE "case_audit_logs" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "userId" UUID,
    "action" "CaseAuditAction" NOT NULL,
    "resourceType" TEXT NOT NULL,
    "resourceId" TEXT,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "case_audit_logs_pkey" PRIMARY KEY ("id")
);

-- AlterTable: meetings
ALTER TABLE "meetings"
  ADD COLUMN "caseId" UUID,
  ADD COLUMN "hearingLabel" TEXT,
  ADD COLUMN "mediaPurgedAt" TIMESTAMP(3),
  ADD COLUMN "mediaPurgedReason" TEXT;

-- CreateIndexes
CREATE INDEX "legal_cases_organizationId_createdAt_idx" ON "legal_cases"("organizationId", "createdAt");
CREATE INDEX "legal_cases_organizationId_area_court_idx" ON "legal_cases"("organizationId", "area", "court");
CREATE INDEX "legal_cases_organizationId_cnjNumber_idx" ON "legal_cases"("organizationId", "cnjNumber");
CREATE UNIQUE INDEX "case_members_caseId_userId_key" ON "case_members"("caseId", "userId");
CREATE INDEX "case_members_organizationId_userId_idx" ON "case_members"("organizationId", "userId");
CREATE INDEX "case_documents_organizationId_caseId_idx" ON "case_documents"("organizationId", "caseId");
CREATE INDEX "case_documents_caseId_docType_idx" ON "case_documents"("caseId", "docType");
CREATE INDEX "case_document_chunks_organizationId_caseId_idx" ON "case_document_chunks"("organizationId", "caseId");
CREATE INDEX "case_document_chunks_documentId_idx" ON "case_document_chunks"("documentId");
CREATE INDEX "case_audit_logs_caseId_createdAt_idx" ON "case_audit_logs"("caseId", "createdAt");
CREATE INDEX "case_audit_logs_organizationId_createdAt_idx" ON "case_audit_logs"("organizationId", "createdAt");
CREATE INDEX "meetings_organizationId_caseId_idx" ON "meetings"("organizationId", "caseId");

-- AddForeignKeys
ALTER TABLE "legal_cases" ADD CONSTRAINT "legal_cases_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "case_members" ADD CONSTRAINT "case_members_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "case_members" ADD CONSTRAINT "case_members_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "legal_cases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "case_members" ADD CONSTRAINT "case_members_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "case_documents" ADD CONSTRAINT "case_documents_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "case_documents" ADD CONSTRAINT "case_documents_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "legal_cases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "case_document_chunks" ADD CONSTRAINT "case_document_chunks_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "case_document_chunks" ADD CONSTRAINT "case_document_chunks_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "legal_cases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "case_document_chunks" ADD CONSTRAINT "case_document_chunks_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "case_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "case_audit_logs" ADD CONSTRAINT "case_audit_logs_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "case_audit_logs" ADD CONSTRAINT "case_audit_logs_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "legal_cases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "case_audit_logs" ADD CONSTRAINT "case_audit_logs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "legal_cases"("id") ON DELETE SET NULL ON UPDATE CASCADE;
