import { UserRole } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

const ALLOWED_ROLES = [UserRole.SELLER, UserRole.MANAGER] as const;
export const ALLOWED_RETENTION_DAYS = [30, 60, 90] as const;

export class UpdateOrganizationDto {
  @IsString()
  @IsNotEmpty()
  @MinLength(2)
  @MaxLength(100)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  name: string;
}

export class CreateInviteDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEmail()
  @MaxLength(254)
  email: string;

  @IsIn(ALLOWED_ROLES)
  role: UserRole;
}

export class UpdateMemberRoleDto {
  @IsIn(ALLOWED_ROLES)
  role: UserRole;
}

export class UpdatePrivacyDto {
  @IsOptional()
  @IsIn(ALLOWED_RETENTION_DAYS)
  retentionDays?: 30 | 60 | 90;

  @IsOptional()
  @IsBoolean()
  acceptConsentPolicy?: boolean;
}
