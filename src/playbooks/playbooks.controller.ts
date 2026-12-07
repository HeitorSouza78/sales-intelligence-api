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
import { WebhookSecretGuard } from '../meetings/webhook-secret.guard.js';
import { CreatePlaybookDto, UpdatePlaybookDto } from './dto/playbook.dto.js';
import { PlaybooksService } from './playbooks.service.js';

@Controller('playbooks')
export class PlaybooksController {
  constructor(private readonly playbooksService: PlaybooksService) {}

  @Get()
  @UseGuards(JwtAuthGuard)
  findAll(@Req() req: AuthenticatedRequest) {
    return this.playbooksService.findAllByOrganization(
      req.user.organizationId,
    );
  }

  @Get('internal/:id')
  @UseGuards(WebhookSecretGuard)
  findForLambda(@Param('id', ParseUUIDPipe) id: string) {
    return this.playbooksService.findForLambdaById(id);
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard)
  findOne(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.playbooksService.findOneById(req.user.organizationId, id);
  }

  @Post()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  create(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreatePlaybookDto,
  ) {
    return this.playbooksService.create(req.user.organizationId, dto);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  update(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePlaybookDto,
  ) {
    return this.playbooksService.update(req.user.organizationId, id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  remove(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.playbooksService.remove(req.user.organizationId, id);
  }
}
