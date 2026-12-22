import {
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

export class ExportCaseDocxDto {
  @IsOptional()
  @IsUUID()
  analysisId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  exportJustification?: string;

  @IsOptional()
  @IsBoolean()
  onlyVerifiedFindings?: boolean;

  @IsOptional()
  @IsBoolean()
  includeDocumentContradictions?: boolean;

  @IsOptional()
  @IsBoolean()
  includeWitnessContradictions?: boolean;

  @IsOptional()
  @IsBoolean()
  includeThesisMatrix?: boolean;

  @IsOptional()
  @IsBoolean()
  includeIncidents?: boolean;

  @IsOptional()
  @IsBoolean()
  includeFullTranscript?: boolean;

  @IsOptional()
  @IsBoolean()
  onlyReviewedSegments?: boolean;
}
