import {
  Body,
  Controller,
  Delete,
  Get,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import type { Response } from 'express';
import {
  type AuthenticatedUser,
  JwtAuthGuard,
} from '../auth/jwt-auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { RolesGuard } from '../auth/roles.guard.js';
import { CrmService } from './crm.service.js';
import { ConnectMockCrmDto, UpdateCrmConnectionDto } from './dto/crm.dto.js';

@Controller('crm')
export class CrmController {
  constructor(private readonly crmService: CrmService) {}

  @UseGuards(JwtAuthGuard)
  @Get('connection')
  getConnection(@Req() req: { user: AuthenticatedUser }) {
    return this.crmService.getConnectionStatus(req.user.organizationId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  @Get('pipedrive/auth-url')
  getPipedriveAuthUrl(@Req() req: { user: AuthenticatedUser }) {
    return this.crmService.getPipedriveAuthUrl(req.user);
  }

  @Get('pipedrive/callback')
  async pipedriveCallback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Res() res: Response,
  ) {
    const redirectUrl = await this.crmService.handlePipedriveCallback(
      code,
      state,
    );
    return res.redirect(redirectUrl);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  @Post('mock/connect')
  connectMock(
    @Req() req: { user: AuthenticatedUser },
    @Body() dto: ConnectMockCrmDto,
  ) {
    return this.crmService.connectMock(req.user, dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  @Patch('connection')
  updateConnection(
    @Req() req: { user: AuthenticatedUser },
    @Body() dto: UpdateCrmConnectionDto,
  ) {
    return this.crmService.updateConnection(req.user, dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  @Delete('connection')
  disconnect(@Req() req: { user: AuthenticatedUser }) {
    return this.crmService.disconnect(req.user);
  }

  @UseGuards(JwtAuthGuard)
  @Get('stages')
  getStages(@Req() req: { user: AuthenticatedUser }) {
    return this.crmService.getStages(req.user.organizationId);
  }

  @UseGuards(JwtAuthGuard)
  @Get('deals/search')
  searchDeals(
    @Req() req: { user: AuthenticatedUser },
    @Query('q') q?: string,
    @Query('email') email?: string,
    @Query('domain') domain?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    return this.crmService.searchDeals(req.user.organizationId, {
      search: q,
      email,
      domain,
      limit: Number.isFinite(limit) ? limit : undefined,
    });
  }
}
