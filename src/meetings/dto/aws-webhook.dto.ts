import { ActionItemType, MeetingStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export const MEETING_ANALYSIS_TYPES = [
  'DEMO',
  'NEGOTIATION',
  'FOLLOW_UP',
  'CLOSING',
] as const;
export type MeetingAnalysisType = (typeof MEETING_ANALYSIS_TYPES)[number];

export const OBJECTION_SEVERITIES = ['LOW', 'MEDIUM', 'HIGH'] as const;
export type ObjectionSeverity = (typeof OBJECTION_SEVERITIES)[number];

export class ActionItemPayloadDto {
  @IsEnum(ActionItemType)
  type: ActionItemType;

  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  description: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(86400)
  timestampSeconds?: number;
}

export class TranscriptSegmentDto {
  @IsNumber()
  @Min(0)
  @Max(86400)
  startSeconds: number;

  @IsNumber()
  @Min(0)
  @Max(86400)
  endSeconds: number;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  speaker?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(4000)
  text: string;
}

export class ObjectionItemDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  category: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  objection: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(86400)
  timestampSeconds?: number;

  @IsOptional()
  @IsIn(OBJECTION_SEVERITIES)
  severity?: ObjectionSeverity;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  handlingFeedback?: string;
}

export class ScorecardCriterionResultDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  criterionId: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  title: string;

  @IsNumber()
  @Min(1)
  @Max(5)
  weight: number;

  @IsBoolean()
  met: boolean;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  score: number;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  evidence?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  coachingTip?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(86400)
  timestampSeconds?: number;
}

export class AwsWebhookDto {
  @IsUUID()
  meetingId: string;

  @IsOptional()
  @IsEnum(MeetingStatus)
  status?: MeetingStatus;

  @IsOptional()
  @IsString()
  @MaxLength(1024)
  audioUrl?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  complianceScore?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  score?: number;

  @IsOptional()
  @IsIn(MEETING_ANALYSIS_TYPES)
  type?: MeetingAnalysisType;

  @IsOptional()
  @IsString()
  @MaxLength(10000)
  complianceNotes?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10000)
  notes?: string;

  @IsArray()
  @ArrayMaxSize(200)
  actionItems: Array<string | ActionItemPayloadDto>;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => ScorecardCriterionResultDto)
  scorecardResults?: ScorecardCriterionResultDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => TranscriptSegmentDto)
  transcriptSegments?: TranscriptSegmentDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ObjectionItemDto)
  objections?: ObjectionItemDto[];
}
