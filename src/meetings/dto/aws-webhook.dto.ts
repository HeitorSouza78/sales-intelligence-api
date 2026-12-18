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
  IsObject,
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

export const DEAL_HEALTH_STATUSES = ['HOT', 'WARM', 'AT_RISK'] as const;
export type DealHealthStatus = (typeof DEAL_HEALTH_STATUSES)[number];

export const MUTUAL_PLAN_OWNERS = ['SELLER', 'PROSPECT'] as const;
export type MutualPlanOwner = (typeof MUTUAL_PLAN_OWNERS)[number];

export const HANDOFF_PROMISE_CATEGORIES = [
  'PRAZO',
  'DESCONTO_PRECO',
  'ESCOPO_ENTREGAVEL',
  'INTEGRACAO_TECNICA',
  'OUTRO',
] as const;
export type HandoffPromiseCategory = (typeof HANDOFF_PROMISE_CATEGORIES)[number];

export const RISK_LEVELS = ['LOW', 'MEDIUM', 'HIGH'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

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

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  segmentIds?: string[];
}

export class TranscriptSegmentDto {
  @IsOptional()
  @IsString()
  @MaxLength(20)
  segmentId?: string;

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

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  segmentIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(600)
  verbatimQuote?: string;

  @IsOptional()
  @IsBoolean()
  verified?: boolean;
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

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  segmentIds?: string[];
}

export class TalkMetricsDto {
  @IsNumber()
  @Min(0)
  @Max(100)
  sellerTalkPercent: number;

  @IsNumber()
  @Min(0)
  @Max(100)
  prospectTalkPercent: number;

  @IsNumber()
  @Min(0)
  @Max(86400)
  longestMonologueSeconds: number;

  @IsNumber()
  @Min(0)
  @Max(500)
  sellerQuestionsCount: number;

  @IsOptional()
  @IsObject()
  speakerMapping?: Record<string, string>;
}

export class MutualActionStepDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  step: string;

  @IsIn(MUTUAL_PLAN_OWNERS)
  owner: MutualPlanOwner;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  dueDateText?: string;
}

export class DealHealthDto {
  @IsIn(DEAL_HEALTH_STATUSES)
  status: DealHealthStatus;

  @IsNumber()
  @Min(0)
  @Max(100)
  winProbability: number;

  @IsArray()
  @ArrayMaxSize(15)
  @IsString({ each: true })
  positiveSignals: string[];

  @IsArray()
  @ArrayMaxSize(15)
  @IsString({ each: true })
  redFlags: string[];

  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => MutualActionStepDto)
  mutualActionPlan: MutualActionStepDto[];
}

export class CoachingRewriteDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  topic: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(86400)
  timestampSeconds?: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  whatYouSaid: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(1200)
  whatToSayNext: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(800)
  rationale: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  segmentIds?: string[];

  @IsOptional()
  @IsBoolean()
  verified?: boolean;
}

export class HandoffPromiseDto {
  @IsIn(HANDOFF_PROMISE_CATEGORIES)
  category: HandoffPromiseCategory;

  @IsString()
  @IsNotEmpty()
  @MaxLength(800)
  promise: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(86400)
  timestampSeconds?: number;

  @IsIn(RISK_LEVELS)
  riskLevel: RiskLevel;

  @IsOptional()
  @IsString()
  @MaxLength(600)
  alertNote?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  segmentIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(600)
  verbatimQuote?: string;

  @IsOptional()
  @IsBoolean()
  verified?: boolean;
}

export class HandoffAuditDto {
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => HandoffPromiseDto)
  promises: HandoffPromiseDto[];

  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  handoffSummary: string;
}

export class WhatsappKitDto {
  @IsString()
  @MaxLength(2500)
  immediateFollowUp: string;

  @IsString()
  @MaxLength(2500)
  followUp48h: string;

  @IsString()
  @MaxLength(2000)
  audioScript30s: string;

  @IsString()
  @MaxLength(2000)
  managerDigest: string;
}

export class AiTelemetryDto {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  sttProvider?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  modelId?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(86400)
  deepgramSeconds?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  inputTokens?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  outputTokens?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  discardedUnverifiedPromisesCount?: number;

  @IsOptional()
  @IsObject()
  stageTimingsMs?: Record<string, number>;
}

export class LegalKeyFactDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(800)
  fact: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  speaker?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  segmentIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(600)
  verbatimQuote?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(86400)
  timestampSeconds?: number;

  @IsOptional()
  @IsBoolean()
  verified?: boolean;
}

export class AwsWebhookDto {
  @IsUUID()
  meetingId: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  promptVersion?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  hearingSummary?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  summary?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => LegalKeyFactDto)
  keyFacts?: LegalKeyFactDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  legalTopics?: string[];

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(86400)
  durationSeconds?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => AiTelemetryDto)
  usageMetrics?: AiTelemetryDto;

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

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  actionItems?: Array<string | ActionItemPayloadDto>;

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

  @IsOptional()
  @ValidateNested()
  @Type(() => TalkMetricsDto)
  talkMetrics?: TalkMetricsDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => DealHealthDto)
  dealHealth?: DealHealthDto;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => CoachingRewriteDto)
  coachingRewrites?: CoachingRewriteDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => HandoffAuditDto)
  handoffAudit?: HandoffAuditDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => WhatsappKitDto)
  whatsappKit?: WhatsappKitDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => AiTelemetryDto)
  aiTelemetry?: AiTelemetryDto;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  proceduralIncidents?: Array<Record<string, unknown>>;
}
