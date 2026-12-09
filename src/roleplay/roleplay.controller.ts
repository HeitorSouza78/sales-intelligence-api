import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import {
  JwtAuthGuard,
  type AuthenticatedRequest,
} from '../auth/jwt-auth.guard.js';
import {
  CreateRoleplaySessionDto,
  ListRoleplaySessionsQueryDto,
  SendRoleplayMessageDto,
} from './dto/roleplay.dto.js';
import {
  type RoleplayScenariosResponse,
  type RoleplaySessionDetail,
  type RoleplaySessionsListResponse,
  RoleplayService,
} from './roleplay.service.js';

@Controller('roleplay')
@UseGuards(JwtAuthGuard)
export class RoleplayController {
  constructor(private readonly roleplayService: RoleplayService) {}

  @Get('scenarios')
  getScenarios(
    @Request() req: AuthenticatedRequest,
  ): Promise<RoleplayScenariosResponse> {
    return this.roleplayService.getScenarios(req.user);
  }

  @Post('sessions')
  @HttpCode(HttpStatus.CREATED)
  createSession(
    @Request() req: AuthenticatedRequest,
    @Body() dto: CreateRoleplaySessionDto,
  ): Promise<RoleplaySessionDetail> {
    return this.roleplayService.createSession(req.user, dto);
  }

  @Get('sessions')
  listSessions(
    @Request() req: AuthenticatedRequest,
    @Query() query: ListRoleplaySessionsQueryDto,
  ): Promise<RoleplaySessionsListResponse> {
    return this.roleplayService.listSessions(req.user, query);
  }

  @Get('sessions/:id')
  getSession(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Request() req: AuthenticatedRequest,
  ): Promise<RoleplaySessionDetail> {
    return this.roleplayService.getSession(id, req.user);
  }

  @Post('sessions/:id/messages')
  @HttpCode(HttpStatus.OK)
  sendMessage(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Request() req: AuthenticatedRequest,
    @Body() dto: SendRoleplayMessageDto,
  ): Promise<RoleplaySessionDetail> {
    return this.roleplayService.sendMessage(id, req.user, dto);
  }

  @Post('sessions/:id/finish')
  @HttpCode(HttpStatus.OK)
  finishSession(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Request() req: AuthenticatedRequest,
  ): Promise<RoleplaySessionDetail> {
    return this.roleplayService.finishSession(id, req.user);
  }

  @Delete('sessions/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteSession(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Request() req: AuthenticatedRequest,
  ): Promise<void> {
    return this.roleplayService.deleteSession(id, req.user);
  }
}
