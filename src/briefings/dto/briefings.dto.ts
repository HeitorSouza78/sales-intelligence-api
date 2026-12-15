import {
  IsArray,
  IsDateString,
  IsEmail,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

export class CreateProspectAccountDto {
  @IsString()
  @MaxLength(160)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  domain?: string;

  @IsOptional()
  @IsEmail()
  primaryContactEmail?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  participantEmails?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(120)
  crmDealId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  crmDealTitle?: string;
}

export class LinkMeetingAccountDto {
  @IsOptional()
  @IsUUID('4')
  prospectAccountId?: string | null;
}

export class GenerateBriefingDto {
  @IsUUID('4')
  prospectAccountId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  calendarEventId?: string;

  @IsOptional()
  @IsDateString()
  scheduledFor?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  focusTopic?: string;
}
