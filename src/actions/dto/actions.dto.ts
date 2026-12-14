import {
  ArrayMinSize,
  IsArray,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

export class UpdateProposedActionDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  targetDealId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  targetDealTitle?: string | null;

  @IsOptional()
  @IsObject()
  payload?: Record<string, unknown>;
}

export class ApproveActionsDto {
  @IsArray()
  @ArrayMinSize(1)
  @IsUUID('4', { each: true })
  actionIds!: string[];

  @IsOptional()
  @IsString()
  @MaxLength(120)
  targetDealId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  targetDealTitle?: string;
}

export class RejectActionDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class CreateApprovalLinkDto {
  @IsUUID('4')
  meetingId!: string;
}

export class SubmitApprovalLinkDto {
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  approveActionIds?: string[];

  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  rejectActionIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(120)
  targetDealId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  targetDealTitle?: string;
}
