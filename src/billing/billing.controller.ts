import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  type RawBodyRequest,
  Req,
  UseGuards,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import type { Request } from 'express';
import {
  type AuthenticatedRequest,
  JwtAuthGuard,
} from '../auth/jwt-auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { RolesGuard } from '../auth/roles.guard.js';
import {
  BillingService,
  type BillingStatusResponse,
} from './billing.service.js';
import {
  CreateCheckoutSessionDto,
  CreateCreditPackCheckoutDto,
} from './dto/billing.dto.js';

@Controller('billing')
export class BillingController {
  constructor(private readonly billingService: BillingService) {}

  @Get('status')
  @UseGuards(JwtAuthGuard)
  getStatus(
    @Req() req: AuthenticatedRequest,
  ): Promise<BillingStatusResponse> {
    return this.billingService.getStatus(req.user);
  }

  @Get('summary')
  @UseGuards(JwtAuthGuard)
  getSummary(
    @Req() req: AuthenticatedRequest,
  ): Promise<BillingStatusResponse> {
    return this.billingService.getStatus(req.user);
  }

  @Post('checkout')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  @HttpCode(HttpStatus.OK)
  createCheckout(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateCheckoutSessionDto,
  ): Promise<{ url: string }> {
    return this.billingService.createCheckoutSession(req.user, dto.plan);
  }

  @Post('checkout-pack')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  @HttpCode(HttpStatus.OK)
  createCreditPackCheckout(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateCreditPackCheckoutDto,
  ): Promise<{ url: string }> {
    return this.billingService.createCreditPackCheckoutSession(
      req.user,
      dto.packKey,
    );
  }

  @Post('portal')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MANAGER)
  @HttpCode(HttpStatus.OK)
  createPortal(@Req() req: AuthenticatedRequest): Promise<{ url: string }> {
    return this.billingService.createPortalSession(req.user);
  }

  @Post('webhooks/stripe')
  @HttpCode(HttpStatus.OK)
  handleStripeWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('stripe-signature') signature?: string,
  ): Promise<{ received: true; duplicate?: boolean }> {
    return this.billingService.handleStripeWebhook(req.rawBody, signature);
  }
}
