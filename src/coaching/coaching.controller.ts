import {
  BadRequestException,
  Controller,
  Get,
  Optional,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import {
  type AuthenticatedRequest,
  JwtAuthGuard,
} from '../auth/jwt-auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { RolesGuard } from '../auth/roles.guard.js';
import { QuotaService } from '../billing/quota.service.js';
import {
  type CoachingOverviewResponse,
  CoachingService,
} from './coaching.service.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller('coaching')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.MANAGER)
export class CoachingController {
  constructor(
    private readonly coachingService: CoachingService,
    @Optional() private readonly quotaService?: QuotaService,
  ) {}

  @Get('overview')
  async getOverview(
    @Req() req: AuthenticatedRequest,
    @Query('days') rawDays?: string,
    @Query('playbookId') playbookId?: string,
  ): Promise<CoachingOverviewResponse> {
    await this.quotaService?.assertCanUseCoaching(req.user.organizationId);
    let parsedDays: number | undefined;
    if (rawDays !== undefined && rawDays !== '') {
      const num = Number(rawDays);
      if (!Number.isInteger(num)) {
        throw new BadRequestException('Parâmetro days deve ser 7, 30 ou 90.');
      }
      parsedDays = num;
    }

    if (
      playbookId !== undefined &&
      playbookId !== '' &&
      !UUID_REGEX.test(playbookId)
    ) {
      throw new BadRequestException('Parâmetro playbookId inválido.');
    }

    return this.coachingService.getOverview(req.user.organizationId, {
      days: parsedDays,
      playbookId: playbookId || undefined,
    });
  }
}
