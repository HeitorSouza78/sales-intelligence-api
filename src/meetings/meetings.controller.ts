import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Optional,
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
import { TrialDemoSeederService } from '../auth/trial-demo-seeder.service.js';
import { AccountsService } from '../briefings/accounts.service.js';
import { LinkMeetingAccountDto } from '../briefings/dto/briefings.dto.js';
import { LinkMeetingCaseDto } from '../cases/dto/cases.dto.js';
import { AwsWebhookDto } from './dto/aws-webhook.dto.js';
import {
  type ConfirmAudioUploadResponse,
  CreateUploadUrlDto,
  UploadUrlResponse,
} from './dto/create-upload-url.dto.js';
import { GenerateFollowUpEmailDto } from './dto/follow-up-email.dto.js';
import {
  ReviewCitationDto,
  UpdateSpeakersDto,
  UpdateTranscriptSegmentDto,
} from './dto/hearing-review.dto.js';
import {
  type FollowUpEmailResponse,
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
  constructor(
    private readonly meetingsService: MeetingsService,
    private readonly trialDemoSeeder: TrialDemoSeederService,
    @Optional() private readonly accountsService?: AccountsService,
  ) {}

  @Get('sla-overview')
  @UseGuards(JwtAuthGuard)
  getSlaOverview(@Req() req: AuthenticatedRequest) {
    return this.meetingsService.getSlaOverview(req.user);
  }

  @Post('seed-demo')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  seedDemo(@Req() req: AuthenticatedRequest) {
    return this.trialDemoSeeder.seedDemoForOrganization({
      organizationId: req.user.organizationId,
      userId: req.user.id,
    });
  }

  @Get()
  @UseGuards(JwtAuthGuard)
  findAll(
    @Req() req: AuthenticatedRequest,
    @Query('limit') rawLimit?: string,
    @Query('cursor') cursor?: string,
    @Query('userId') filterUserId?: string,
  ): Promise<PaginatedMeetingsResponse> {
    let parsedLimit: number | undefined;
    if (rawLimit !== undefined && rawLimit !== '') {
      const num = Number(rawLimit);
      if (!Number.isInteger(num) || num < 1) {
        throw new BadRequestException(
          'Parâmetro limit deve ser um inteiro positivo.',
        );
      }
      parsedLimit = num;
    }

    if (cursor !== undefined && cursor !== '' && !UUID_REGEX.test(cursor)) {
      throw new BadRequestException('Parâmetro cursor inválido.');
    }

    if (
      filterUserId !== undefined &&
      filterUserId !== '' &&
      !UUID_REGEX.test(filterUserId)
    ) {
      throw new BadRequestException('Parâmetro userId inválido.');
    }

    return this.meetingsService.findAllForActor(req.user, {
      limit: parsedLimit,
      cursor: cursor || undefined,
      filterUserId: filterUserId || undefined,
    });
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard)
  findOne(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<MeetingDetailResponse> {
    return this.meetingsService.findOneById(id, req.user, req);
  }

  @Get(':id/media-url')
  @UseGuards(JwtAuthGuard)
  getFreshMediaUrl(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.meetingsService.getFreshMediaUrl(id, req.user, req);
  }

  @Patch(':id/case')
  @UseGuards(JwtAuthGuard)
  linkCase(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: LinkMeetingCaseDto,
  ) {
    return this.meetingsService.linkMeetingToCase(id, req.user, dto, req);
  }

  @Patch(':id/speakers')
  @UseGuards(JwtAuthGuard)
  updateSpeakers(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSpeakersDto,
  ) {
    return this.meetingsService.updateSpeakers(id, req.user, dto, req);
  }

  @Patch(':id/segments/:segmentId')
  @UseGuards(JwtAuthGuard)
  updateTranscriptSegment(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('segmentId') segmentId: string,
    @Body() dto: UpdateTranscriptSegmentDto,
  ) {
    return this.meetingsService.updateTranscriptSegment(
      id,
      segmentId,
      req.user,
      dto,
      req,
    );
  }

  @Patch(':id/citations/review')
  @UseGuards(JwtAuthGuard)
  reviewCitation(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReviewCitationDto,
  ) {
    return this.meetingsService.reviewCitation(id, req.user, dto, req);
  }

  @Patch(':id/account')
  @UseGuards(JwtAuthGuard)
  linkAccount(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: LinkMeetingAccountDto,
  ) {
    if (!this.accountsService) {
      throw new NotFoundException('Rota desativada na plataforma Oitiva.');
    }
    return this.accountsService.linkMeetingToAccount(
      req.user,
      id,
      dto.prospectAccountId ?? null,
    );
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  remove(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ deleted: true; s3ObjectsDeleted: number }> {
    return this.meetingsService.removeById(id, req.user, req);
  }

  @Post(':id/reprocess')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ThrottlerGuard, JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  reprocess(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ReprocessMeetingResponse> {
    return this.meetingsService.reprocessById(id, req.user);
  }

  @Post(':id/follow-up-email')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ThrottlerGuard, JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  generateFollowUpEmail(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: GenerateFollowUpEmailDto,
  ): Promise<FollowUpEmailResponse> {
    return this.meetingsService.generateFollowUpEmail(id, req.user, dto);
  }

  @Post('upload-url')
  @UseGuards(ThrottlerGuard, JwtAuthGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  createUploadUrl(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateUploadUrlDto,
  ): Promise<UploadUrlResponse> {
    return this.meetingsService.createUploadUrl(req.user, dto, req);
  }

  @Post(':id/confirm-audio-upload')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ThrottlerGuard, JwtAuthGuard)
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  confirmAudioUpload(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ConfirmAudioUploadResponse> {
    return this.meetingsService.confirmAudioUpload(id, req.user);
  }

  @Post('webhook/aws')
  @HttpCode(HttpStatus.OK)
  @UseGuards(WebhookSecretGuard)
  handleAwsWebhook(@Body() dto: AwsWebhookDto): Promise<{ meetingId: string }> {
    return this.meetingsService.processAwsWebhook(dto);
  }
}
