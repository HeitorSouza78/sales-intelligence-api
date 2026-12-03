import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import {
  getClearRefreshCookieOptions,
  getRefreshCookieOptions,
  type PublicAuthResponse,
  type PublicAuthTokens,
  type PublicUser,
  REFRESH_COOKIE_NAME,
} from './auth.constants.js';
import { AuthService } from './auth.service.js';
import { LoginDto, RegisterDto } from './dto/auth.dto.js';
import { type AuthenticatedRequest, JwtAuthGuard } from './jwt-auth.guard.js';

@Controller('auth')
@UseGuards(ThrottlerGuard)
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('register')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async register(
    @Body() dto: RegisterDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PublicAuthResponse> {
    const { refreshToken, ...publicResponse } =
      await this.authService.register(dto);
    res.cookie(
      REFRESH_COOKIE_NAME,
      refreshToken,
      getRefreshCookieOptions(),
    );
    return publicResponse;
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60000 } }) // anti força bruta
  async login(
    @Body() dto: LoginDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PublicAuthResponse> {
    const { refreshToken, ...publicResponse } =
      await this.authService.login(dto);
    res.cookie(
      REFRESH_COOKIE_NAME,
      refreshToken,
      getRefreshCookieOptions(),
    );
    return publicResponse;
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PublicAuthTokens> {
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const rawRefreshToken =
      typeof cookies?.[REFRESH_COOKIE_NAME] === 'string'
        ? cookies[REFRESH_COOKIE_NAME]
        : undefined;
    if (!rawRefreshToken) {
      throw new UnauthorizedException('Sessão inválida ou expirada');
    }

    try {
      const { refreshToken, ...publicTokens } =
        await this.authService.refresh(rawRefreshToken);
      res.cookie(
        REFRESH_COOKIE_NAME,
        refreshToken,
        getRefreshCookieOptions(),
      );
      return publicTokens;
    } catch (error) {
      // Em token inválido, expirado ou detecção de reuso, limpa o cookie HttpOnly.
      res.clearCookie(REFRESH_COOKIE_NAME, getClearRefreshCookieOptions());
      throw error;
    }
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(JwtAuthGuard)
  async logout(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    try {
      await this.authService.logout(req.user.id);
    } finally {
      res.clearCookie(REFRESH_COOKIE_NAME, getClearRefreshCookieOptions());
    }
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  me(@Req() req: AuthenticatedRequest): Promise<PublicUser> {
    return this.authService.getProfile(req.user.id);
  }
}
