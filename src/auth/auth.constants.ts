import type { Plan, Prisma, UserRole } from '@prisma/client';
import type { CookieOptions } from 'express';

/** Access Token curto: limita a janela de abuso caso vaze. */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutos
/** Refresh Token longo, rotacionado a cada uso e revogável (hash no banco). */
export const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 dias
/** Nome do cookie HttpOnly que carrega o Refresh Token. */
export const REFRESH_COOKIE_NAME = 'refresh_token';

export type TokenType = 'access' | 'refresh';

export interface JwtPayload {
  sub: string;
  type: TokenType;
  orgId?: string;
  role?: UserRole;
  jti?: string;
}

export interface PublicOrganization {
  id: string;
  name: string;
  plan: Plan;
}

/**
 * Allowlist de campos públicos do usuário.
 * passwordHash e refreshTokenHash NUNCA são selecionados aqui, então
 * é impossível que vazem em respostas que usem este select.
 */
export const PUBLIC_USER_SELECT = {
  id: true,
  organizationId: true,
  name: true,
  email: true,
  role: true,
  plan: true,
  createdAt: true,
  organization: {
    select: {
      id: true,
      name: true,
      plan: true,
    },
  },
} as const satisfies Prisma.UserSelect;

export interface PublicUser {
  id: string;
  organizationId: string;
  name: string;
  email: string;
  role: UserRole;
  plan: Plan;
  createdAt: Date;
  organization: PublicOrganization;
}

export function normalizePublicUser(raw: {
  id: string;
  organizationId: string;
  name: string;
  email: string;
  role: UserRole;
  plan: Plan;
  createdAt: Date;
  organization: PublicOrganization;
}): PublicUser {
  return {
    id: raw.id,
    organizationId: raw.organizationId,
    name: raw.name,
    email: raw.email,
    role: raw.role,
    // Organization.plan é a fonte de verdade para tiering de IA e UI.
    plan: raw.organization.plan,
    createdAt: raw.createdAt,
    organization: raw.organization,
  };
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  user?: PublicUser;
}

export interface AuthResponse extends AuthTokens {
  user: PublicUser;
}

/** Resposta pública de refresh/login: refreshToken trafega apenas no cookie HttpOnly. */
export interface PublicAuthTokens {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  user?: PublicUser;
}

export interface PublicAuthResponse extends PublicAuthTokens {
  user: PublicUser;
}

export function isProductionCookieEnv(): boolean {
  return (
    process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER)
  );
}

export function getRefreshCookieOptions(
  isProd = isProductionCookieEnv(),
): CookieOptions {
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    path: '/auth',
    maxAge: REFRESH_TOKEN_TTL_SECONDS * 1000,
  };
}

export function getClearRefreshCookieOptions(
  isProd = isProductionCookieEnv(),
): CookieOptions {
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    path: '/auth',
  };
}
