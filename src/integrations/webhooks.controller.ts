import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { UserRole, WebhookDeliveryStatus } from '@prisma/client';
import {
  JwtAuthGuard,
  type AuthenticatedRequest,
} from '../auth/jwt-auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { RolesGuard } from '../auth/roles.guard.js';
import { QuotaService } from '../billing/quota.service.js';
import { CreateWebhookDto, UpdateWebhookDto } from './dto/webhook.dto.js';
import { WebhooksService } from './webhooks.service.js';

@Controller('integrations/webhooks')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.MANAGER)
export class WebhooksController {
  constructor(
    private readonly webhooksService: WebhooksService,
    @Optional() private readonly quotaService?: QuotaService,
  ) {}

  @Post()
  async create(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateWebhookDto,
  ) {
    await this.quotaService?.assertCanUseWebhooks(req.user.organizationId);
    return this.webhooksService.create(
      req.user.organizationId,
      req.user.id,
      dto,
    );
  }

  @Get()
  async findAll(@Req() req: AuthenticatedRequest) {
    await this.quotaService?.assertCanUseWebhooks(req.user.organizationId);
    return this.webhooksService.findAllByOrganization(req.user.organizationId);
  }

  @Get('deliveries')
  async listDeliveries(
    @Req() req: AuthenticatedRequest,
    @Query('endpointId') endpointId?: string,
    @Query('status') rawStatus?: string,
    @Query('limit') rawLimit?: string,
  ) {
    await this.quotaService?.assertCanUseWebhooks(req.user.organizationId);
    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (endpointId && !uuidRegex.test(endpointId)) {
      throw new BadRequestException('Parâmetro endpointId inválido.');
    }

    let status: WebhookDeliveryStatus | undefined;
    if (rawStatus && rawStatus.trim() !== '') {
      const normalized = rawStatus.trim().toUpperCase();
      if (
        !Object.values(WebhookDeliveryStatus).includes(
          normalized as WebhookDeliveryStatus,
        )
      ) {
        throw new BadRequestException('Parâmetro status inválido.');
      }
      status = normalized as WebhookDeliveryStatus;
    }

    let limit: number | undefined;
    if (rawLimit !== undefined && rawLimit !== '') {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        throw new BadRequestException(
          'Parâmetro limit deve ser um inteiro entre 1 e 100.',
        );
      }
      limit = parsed;
    }

    return this.webhooksService.listDeliveries(req.user.organizationId, {
      endpointId: endpointId || undefined,
      status,
      limit,
    });
  }

  @Post('deliveries/:id/retry')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  async retryDelivery(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.webhooksService.retryDelivery(req.user.organizationId, id);
  }

  @Patch(':id')
  async update(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateWebhookDto,
  ) {
    return this.webhooksService.update(req.user.organizationId, id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await this.webhooksService.remove(req.user.organizationId, id);
  }

  @Post(':id/test')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async sendTest(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.webhooksService.sendTestWebhook(req.user.organizationId, id);
  }
}
