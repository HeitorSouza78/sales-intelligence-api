import {
  CaseDocumentType,
  CaseMemberRole,
  CasePartySide,
  CourtCode,
  LegalArea,
  MediaRetentionPolicy,
} from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export const MAX_PDF_FILE_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB

export class CreateLegalCaseDto {
  @IsOptional()
  @IsString()
  @MaxLength(32)
  cnjNumber?: string | null;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title!: string;

  @IsOptional()
  @IsEnum(LegalArea)
  area?: LegalArea;

  @IsOptional()
  @IsEnum(CourtCode)
  court?: CourtCode;

  @IsOptional()
  @IsEnum(CasePartySide)
  representingSide?: CasePartySide;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  opposingPartyName?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  clientPartyName?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string | null;

  @IsOptional()
  @IsBoolean()
  isSecretJustice?: boolean;

  @IsOptional()
  @IsEnum(MediaRetentionPolicy)
  mediaRetentionPolicy?: MediaRetentionPolicy;
}

export class UpdateLegalCaseDto {
  @IsOptional()
  @IsString()
  @MaxLength(32)
  cnjNumber?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsEnum(LegalArea)
  area?: LegalArea;

  @IsOptional()
  @IsEnum(CourtCode)
  court?: CourtCode;

  @IsOptional()
  @IsEnum(CasePartySide)
  representingSide?: CasePartySide;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  opposingPartyName?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  clientPartyName?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string | null;

  @IsOptional()
  @IsBoolean()
  isSecretJustice?: boolean;

  @IsOptional()
  @IsEnum(MediaRetentionPolicy)
  mediaRetentionPolicy?: MediaRetentionPolicy;
}

export class AddCaseMemberDto {
  @IsUUID('4')
  userId!: string;

  @IsOptional()
  @IsEnum(CaseMemberRole)
  role?: CaseMemberRole;
}

export class RequestDocumentUploadDto {
  @IsEnum(CaseDocumentType)
  docType!: CaseDocumentType;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  fileName!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PDF_FILE_SIZE_BYTES)
  fileSizeBytes!: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  mimeType?: string;
}

export class LinkMeetingCaseDto {
  @IsOptional()
  @IsUUID('4')
  caseId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  hearingLabel?: string | null;
}
