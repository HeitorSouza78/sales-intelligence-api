import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ProposedActionStatus } from '@prisma/client';
import type { Request } from 'express';
import {
  type AuthenticatedUser,
  JwtAuthGuard,
} from '../auth/jwt-auth.guard.js';
import { ActionsService, type RequestAuditMeta } from './actions.service.js';
import {
  ApproveActionsDto,
  CreateApprovalLinkDto,
  RejectActionDto,
  SubmitApprovalLinkDto,
  UpdateProposedActionDto,
} from './dto/actions.dto.js';

function extractAuditMeta(req: Request): RequestAuditMeta {
  const forwarded = req.headers['x-forwarded-for'];
  const ip =
    typeof forwarded === 'string'
      ? forwarded.split(',')[0].trim()
      : (req.ip ?? null);
  const userAgent =
    typeof req.headers['user-agent'] === 'string'
      ? req.headers['user-agent'].slice(0, 250)
      : null;
  return { ip, userAgent };
}

@Controller('actions')
export class ActionsController {
  constructor(private readonly actionsService: ActionsService) {}

  @UseGuards(JwtAuthGuard)
  @Get()
  listActions(
    @Req() req: { user: AuthenticatedUser },
    @Query('meetingId') meetingId?: string,
    @Query('status') status?: ProposedActionStatus,
    @Query('limit') limitRaw?: string,
  ) {
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    return this.actionsService.listActions(req.user, {
      meetingId: meetingId || undefined,
      status: status || undefined,
      limit: Number.isFinite(limit) ? limit : undefined,
    });
  }

  @UseGuards(JwtAuthGuard)
  @Post('meetings/:meetingId/generate')
  generateForMeeting(
    @Req() req: { user: AuthenticatedUser },
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
  ) {
    return this.actionsService.generateForMeetingAsActor(req.user, meetingId);
  }

  @UseGuards(JwtAuthGuard)
  @Patch(':id')
  updateAction(
    @Req() req: { user: AuthenticatedUser },
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateProposedActionDto,
  ) {
    return this.actionsService.updateAction(req.user, id, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post('approve')
  approveActions(
    @Req() req: Request & { user: AuthenticatedUser },
    @Body() dto: ApproveActionsDto,
  ) {
    return this.actionsService.approveActions(
      req.user,
      dto,
      extractAuditMeta(req),
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/reject')
  rejectAction(
    @Req() req: Request & { user: AuthenticatedUser },
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: RejectActionDto,
  ) {
    return this.actionsService.rejectAction(
      req.user,
      id,
      dto.reason,
      extractAuditMeta(req),
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/retry')
  retryAction(
    @Req() req: Request & { user: AuthenticatedUser },
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.actionsService.retryAction(req.user, id, extractAuditMeta(req));
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/undo')
  undoAction(
    @Req() req: Request & { user: AuthenticatedUser },
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.actionsService.undoAction(req.user, id, extractAuditMeta(req));
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/audit')
  getAudit(
    @Req() req: { user: AuthenticatedUser },
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.actionsService.getActionAudit(req.user, id);
  }

  @UseGuards(JwtAuthGuard)
  @Post('approval-link')
  createApprovalLink(
    @Req() req: { user: AuthenticatedUser },
    @Body() dto: CreateApprovalLinkDto,
  ) {
    return this.actionsService.createApprovalLink(req.user, dto.meetingId);
  }

  // ─── Rotas Públicas de Aprovação 1-Toque (token SHA-256) ──────────

  @Get('approve-link/:token')
  getApprovalLinkContext(@Param('token') token: string) {
    return this.actionsService.getApprovalLinkContext(token);
  }

  @Get('approve-link/:token/deals')
  searchDealsByApprovalToken(
    @Param('token') token: string,
    @Query('q') q?: string,
  ) {
    return this.actionsService.searchDealsByApprovalToken(token, q);
  }

  @Post('approve-link/:token/submit')
  submitApprovalLink(
    @Param('token') token: string,
    @Body() dto: SubmitApprovalLinkDto,
    @Req() req: Request,
  ) {
    return this.actionsService.submitApprovalLink(
      token,
      dto,
      extractAuditMeta(req),
    );
  }
}
