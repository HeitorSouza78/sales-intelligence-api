import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export const PLAYBOOK_METHODOLOGIES = [
  'SPIN',
  'BANT',
  'MEDDIC',
  'GPCT',
  'CUSTOM',
] as const;

export type PlaybookMethodology = (typeof PLAYBOOK_METHODOLOGIES)[number];

export class PlaybookCriterionDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  id?: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(2)
  @MaxLength(120)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  title: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(5)
  @MaxLength(400)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  question: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  weight: number;
}

export class CreatePlaybookDto {
  @IsString()
  @IsNotEmpty()
  @MinLength(2)
  @MaxLength(100)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  name: string;

  @IsIn(PLAYBOOK_METHODOLOGIES)
  methodology: PlaybookMethodology;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  description?: string;

  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(15)
  @ValidateNested({ each: true })
  @Type(() => PlaybookCriterionDto)
  criteria: PlaybookCriterionDto[];

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdatePlaybookDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  name?: string;

  @IsOptional()
  @IsIn(PLAYBOOK_METHODOLOGIES)
  methodology?: PlaybookMethodology;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  description?: string;

  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(15)
  @ValidateNested({ each: true })
  @Type(() => PlaybookCriterionDto)
  criteria?: PlaybookCriterionDto[];

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
