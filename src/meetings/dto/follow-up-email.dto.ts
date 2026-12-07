import { IsBoolean, IsIn, IsOptional } from 'class-validator';

export const FOLLOW_UP_TONES = [
  'CONSULTATIVE',
  'DIRECT',
  'EXECUTIVE',
] as const;

export type FollowUpTone = (typeof FOLLOW_UP_TONES)[number];

export class GenerateFollowUpEmailDto {
  @IsOptional()
  @IsIn(FOLLOW_UP_TONES)
  tone?: FollowUpTone;

  @IsOptional()
  @IsBoolean()
  regenerate?: boolean;
}
