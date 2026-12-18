import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class RunCaseAnalysisDto {
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  thesisKeys!: string[];

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  customPoints?: string;
}

export class ReviewCaseFindingDto {
  @IsBoolean()
  verified!: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(600)
  note?: string;
}
