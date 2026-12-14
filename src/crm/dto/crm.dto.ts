import {
  IsBoolean,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class UpdateCrmConnectionDto {
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  @IsOptional()
  @IsObject()
  fieldMapping?: {
    hotStageId?: string | null;
    warmStageId?: string | null;
    atRiskStageId?: string | null;
    defaultActivityType?: string | null;
    autoSyncScorecard?: boolean;
  };
}

export class ConnectMockCrmDto {
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  accountLabel?: string;
}
