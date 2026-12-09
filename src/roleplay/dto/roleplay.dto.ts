import { RoleplayDifficulty, RoleplayStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class CreateRoleplaySessionDto {
  @IsOptional()
  @IsUUID()
  meetingId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(99)
  objectionIndex?: number;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  title?: string;

  @IsOptional()
  @IsUUID()
  playbookId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  targetObjection?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  objectionCategory?: string;

  @IsOptional()
  @IsString()
  @MaxLength(400)
  prospectPersona?: string;

  @IsOptional()
  @IsEnum(RoleplayDifficulty)
  difficulty?: RoleplayDifficulty;
}

export class SendRoleplayMessageDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1500)
  content: string;
}

export class ListRoleplaySessionsQueryDto {
  @IsOptional()
  @IsUUID()
  userId?: string;

  @IsOptional()
  @IsEnum(RoleplayStatus)
  status?: RoleplayStatus;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}
