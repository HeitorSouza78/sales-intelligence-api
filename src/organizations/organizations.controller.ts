import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import {
  type AuthenticatedRequest,
  JwtAuthGuard,
} from '../auth/jwt-auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { RolesGuard } from '../auth/roles.guard.js';
import {
  CreateInviteDto,
  UpdateMemberRoleDto,
  UpdateOrganizationDto,
  UpdatePrivacyDto,
} from './dto/organization.dto.js';
import { OrganizationsService } from './organizations.service.js';

@Controller(['organization', 'organizations'])
export class OrganizationsController {
  constructor(private readonly organizationsService: OrganizationsService) {}

  @Get()
  @UseGuards(JwtAuthGuard)
  getOrganization(@Req() req: AuthenticatedRequest) {
    return this.organizationsService.getOrganization(req.user.organizationId);
  }

  @Patch()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  updateOrganization(
    @Req() req: AuthenticatedRequest,
    @Body() dto: UpdateOrganizationDto,
  ) {
    return this.organizationsService.updateOrganization(
      req.user.organizationId,
      dto,
    );
  }

  @Patch('privacy')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  updatePrivacy(
    @Req() req: AuthenticatedRequest,
    @Body() dto: UpdatePrivacyDto,
  ) {
    return this.organizationsService.updatePrivacy(
      req.user.organizationId,
      dto,
    );
  }

  @Get('members')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  listMembers(@Req() req: AuthenticatedRequest) {
    return this.organizationsService.listMembersAndInvites(
      req.user.organizationId,
    );
  }

  @Post('invites')
  @UseGuards(ThrottlerGuard, JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  createInvite(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateInviteDto,
  ) {
    return this.organizationsService.createInvite(
      req.user.organizationId,
      req.user.id,
      dto,
    );
  }

  @Delete('invites/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  revokeInvite(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.organizationsService.revokeInvite(req.user.organizationId, id);
  }

  @Patch('members/:id/role')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  updateMemberRole(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateMemberRoleDto,
  ) {
    return this.organizationsService.updateMemberRole(
      req.user.organizationId,
      id,
      dto,
    );
  }

  @Delete('members/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  removeMember(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.organizationsService.removeMember(
      req.user.organizationId,
      req.user.id,
      id,
    );
  }

  @Get('invites/preview')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  previewInvite(@Query('token') token: string) {
    return this.organizationsService.previewInvite(token);
  }
}
