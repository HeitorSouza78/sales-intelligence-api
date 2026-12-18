import {
  IsBoolean,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class UpdateSpeakersDto {
  @IsObject()
  speakers!: Record<
    string,
    {
      name?: string;
      role: string;
      notes?: string;
    }
  >;
}

export class UpdateTranscriptSegmentDto {
  @IsOptional()
  @IsString()
  @MaxLength(8000)
  text?: string;

  @IsOptional()
  @IsBoolean()
  restoreOriginal?: boolean;

  @IsOptional()
  @IsBoolean()
  markReviewed?: boolean;
}

export class ReviewCitationDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  citationKey!: string;

  @IsBoolean()
  verified!: boolean;
}
