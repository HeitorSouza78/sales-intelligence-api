import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Response } from 'express';
import {
  type AuthenticatedRequest,
  JwtAuthGuard,
} from '../auth/jwt-auth.guard.js';
import {
  type CalendarStatusResponse,
  type CalendarSyncResponse,
  CaptureService,
  type DispatchedBotResponse,
  type ImportedUrlResponse,
} from './capture.service.js';
import {
  DispatchBotDto,
  ImportUrlDto,
  UpdateCalendarPreferencesDto,
} from './dto/capture.dto.js';

@Controller('capture')
export class CaptureController {
  constructor(private readonly captureService: CaptureService) {}

  @Post('bot')
  @UseGuards(ThrottlerGuard, JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  dispatchBot(
    @Req() req: AuthenticatedRequest,
    @Body() dto: DispatchBotDto,
  ): Promise<DispatchedBotResponse> {
    return this.captureService.dispatchBot(req.user, dto);
  }

  @Post('import-url')
  @HttpCode(HttpStatus.ACCEPTED)
  @UseGuards(ThrottlerGuard, JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  importFromUrl(
    @Req() req: AuthenticatedRequest,
    @Body() dto: ImportUrlDto,
  ): Promise<ImportedUrlResponse> {
    return this.captureService.importFromUrl(req.user, dto);
  }

  @Post('webhooks/recall')
  @HttpCode(HttpStatus.OK)
  handleRecallWebhook(
    @Headers('x-recall-webhook-secret') secretHeader: string | undefined,
    @Body() payload: Record<string, unknown>,
  ) {
    return this.captureService.handleRecallWebhook(secretHeader, payload);
  }

  @Get('calendar/auth-url')
  @UseGuards(JwtAuthGuard)
  getCalendarAuthUrl(@Req() req: AuthenticatedRequest): { authUrl: string } {
    return this.captureService.getCalendarAuthUrl(req.user);
  }

  @Get('calendar/callback')
  async handleCalendarCallback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    if (!code || !state) {
      throw new BadRequestException(
        'Parâmetros code e state são obrigatórios no callback OAuth.',
      );
    }
    const { redirectUrl } = await this.captureService.handleCalendarCallback(
      code,
      state,
    );
    res.redirect(302, redirectUrl);
  }

  @Get('calendar/status')
  @UseGuards(JwtAuthGuard)
  getCalendarStatus(
    @Req() req: AuthenticatedRequest,
  ): Promise<CalendarStatusResponse> {
    return this.captureService.getCalendarStatus(req.user);
  }

  @Patch('calendar/preferences')
  @UseGuards(JwtAuthGuard)
  updateCalendarPreferences(
    @Req() req: AuthenticatedRequest,
    @Body() dto: UpdateCalendarPreferencesDto,
  ): Promise<CalendarStatusResponse> {
    return this.captureService.updateCalendarPreferences(req.user, dto);
  }

  @Delete('calendar')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(JwtAuthGuard)
  disconnectCalendar(@Req() req: AuthenticatedRequest): Promise<void> {
    return this.captureService.disconnectCalendar(req.user);
  }

  @Post('calendar/sync')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ThrottlerGuard, JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  syncCalendar(
    @Req() req: AuthenticatedRequest,
  ): Promise<CalendarSyncResponse> {
    return this.captureService.syncCalendar(req.user);
  }
}
