import {
  BadRequestException,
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
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import {
  type AuthenticatedRequest,
  JwtAuthGuard,
} from '../auth/jwt-auth.guard.js';
import { AwsWebhookDto } from './dto/aws-webhook.dto.js';
import {
  CreateUploadUrlDto,
  UploadUrlResponse,
} from './dto/create-upload-url.dto.js';
import {
  type MeetingDetailResponse,
  MeetingsService,
  type PaginatedMeetingsResponse,
  type ReprocessMeetingResponse,
} from './meetings.service.js';
import { WebhookSecretGuard } from './webhook-secret.guard.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller('meetings')
export class MeetingsController {
  constructor(private readonly meetingsService: MeetingsService) {}

  @Get()
  @UseGuards(JwtAuthGuard)
  findAll(
    @Req() req: AuthenticatedRequest,
    @Query('limit') rawLimit?: string,
    @Query('cursor') cursor?: string,
  ): Promise<PaginatedMeetingsResponse> {
    let parsedLimit: number | undefined;
    if (rawLimit !== undefined && rawLimit !== '') {
      const num = Number(rawLimit);
      if (!Number.isInteger(num) || num < 1) {
        throw new BadRequestException('Parâmetro limit deve ser um inteiro positivo.');
      }
      parsedLimit = num;
    }

    if (cursor !== undefined && cursor !== '' && !UUID_REGEX.test(cursor)) {
      throw new BadRequestException('Parâmetro cursor inválido.');
    }

    return this.meetingsService.findAllByUser(req.user.id, {
      limit: parsedLimit,
      cursor: cursor || undefined,
    });
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard)
  findOne(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<MeetingDetailResponse> {
    return this.meetingsService.findOneById(id, req.user.id);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(JwtAuthGuard)
  remove(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.meetingsService.removeById(id, req.user.id);
  }

  @Post(':id/reprocess')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ThrottlerGuard, JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  reprocess(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ReprocessMeetingResponse> {
    return this.meetingsService.reprocessById(id, req.user.id);
  }

  @Post('upload-url')
  @UseGuards(ThrottlerGuard, JwtAuthGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  createUploadUrl(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateUploadUrlDto,
  ): Promise<UploadUrlResponse> {
    return this.meetingsService.createUploadUrl(req.user.id, dto);
  }

  @Post('webhook/aws')
  @HttpCode(HttpStatus.OK)
  @UseGuards(WebhookSecretGuard)
  handleAwsWebhook(@Body() dto: AwsWebhookDto): Promise<{ meetingId: string }> {
    return this.meetingsService.processAwsWebhook(dto);
  }
}
