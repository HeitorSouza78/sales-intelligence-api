import { IsBoolean, IsOptional, IsUUID } from 'class-validator';

export class ExportCaseDocxDto {
  @IsOptional()
  @IsUUID()
  analysisId?: string;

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
