import {
  IsBoolean,
  IsIn,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
} from 'class-validator';

export const AUTO_JOIN_MODES = [
  'ALL_WITH_LINK',
  'EXTERNAL_ONLY',
  'MANUAL',
] as const;

export type AutoJoinMode = (typeof AUTO_JOIN_MODES)[number];

export class DispatchBotDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  meetingUrl: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsUUID()
  playbookId?: string;

  @IsOptional()
  @IsISO8601()
  joinAt?: string;

  @IsOptional()
  @IsBoolean()
  recordingConsentConfirmed?: boolean;
}

export class ImportUrlDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  recordingUrl: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title: string;

  @IsOptional()
  @IsUUID()
  playbookId?: string;

  @IsOptional()
  @IsBoolean()
  recordingConsentConfirmed?: boolean;
}

export class UpdateCalendarPreferencesDto {
  @IsOptional()
  @IsIn(AUTO_JOIN_MODES)
  autoJoinMode?: AutoJoinMode;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  defaultPlaybookId?: string | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
