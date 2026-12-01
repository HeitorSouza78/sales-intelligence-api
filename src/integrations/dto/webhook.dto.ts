import {
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export const WEBHOOK_SUBSCRIBABLE_EVENTS = [
  'MEETING_COMPLETED',
  'LOW_COMPLIANCE_ALERT',
] as const;

export type WebhookSubscribableEvent = (typeof WEBHOOK_SUBSCRIBABLE_EVENTS)[number];
export type WebhookEventType = WebhookSubscribableEvent | 'WEBHOOK_TEST';

export class CreateWebhookDto {
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name!: string;

  @IsString()
  @MinLength(10)
  @MaxLength(2048)
  url!: string;

  @IsArray()
  @ArrayNotEmpty()
  @IsIn(WEBHOOK_SUBSCRIBABLE_EVENTS, { each: true })
  events!: WebhookSubscribableEvent[];

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  complianceThreshold?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateWebhookDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsString()
  @MinLength(10)
  @MaxLength(2048)
  url?: string;

  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsIn(WEBHOOK_SUBSCRIBABLE_EVENTS, { each: true })
  events?: WebhookSubscribableEvent[];

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  complianceThreshold?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
