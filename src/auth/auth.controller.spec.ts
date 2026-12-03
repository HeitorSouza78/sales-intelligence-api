import { UnauthorizedException } from '@nestjs/common';
import { Plan, UserRole } from '@prisma/client';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { REFRESH_COOKIE_NAME } from './auth.constants.js';
import { AuthController } from './auth.controller.js';
import type { AuthService } from './auth.service.js';
import type { AuthenticatedRequest } from './jwt-auth.guard.js';

const MOCK_USER = {
  id: 'a1a1a1a1-0000-4000-8000-000000000001',
  organizationId: '00000000-0000-4000-8000-000000000001',
  name: 'Heitor',
  email: 'heitor@empresa.com',
  role: UserRole.MANAGER,
  plan: Plan.BASIC,
  createdAt: new Date('2026-12-01T10:00:00Z'),
  organization: {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Workspace de Heitor',
    plan: Plan.BASIC,
  },
};

function makeResponseMock() {
  const cookie = vi.fn();
  const clearCookie = vi.fn();
  return {
    res: { cookie, clearCookie } as unknown as Response,
    cookie,
    clearCookie,
  };
}

describe('AuthController (HttpOnly Refresh Cookie)', () => {
  it('login envia refresh_token em cookie HttpOnly e NUNCA retorna refreshToken no JSON', async () => {
    const loginMock = vi.fn().mockResolvedValue({
      user: MOCK_USER,
      accessToken: 'access-1',
      refreshToken: 'refresh-secret-1',
      tokenType: 'Bearer' as const,
      expiresIn: 900,
    });
    const controller = new AuthController({
      login: loginMock,
    } as unknown as AuthService);
    const { res, cookie } = makeResponseMock();

    const body = await controller.login(
      { email: 'heitor@empresa.com', password: 'Password123' },
      res,
    );

    expect(body).toEqual({
      user: MOCK_USER,
      accessToken: 'access-1',
      tokenType: 'Bearer',
      expiresIn: 900,
    });
    expect('refreshToken' in body).toBe(false);
    expect(cookie).toHaveBeenCalledWith(
      REFRESH_COOKIE_NAME,
      'refresh-secret-1',
      expect.objectContaining({
        httpOnly: true,
        path: '/auth',
      }),
    );
  });

  it('refresh lê o cookie refresh_token, rotaciona o cookie e omite refreshToken do JSON', async () => {
    const refreshMock = vi.fn().mockResolvedValue({
      accessToken: 'access-2',
      refreshToken: 'refresh-secret-2',
      tokenType: 'Bearer' as const,
      expiresIn: 900,
    });
    const controller = new AuthController({
      refresh: refreshMock,
    } as unknown as AuthService);
    const { res, cookie } = makeResponseMock();

    const req = {
      cookies: { [REFRESH_COOKIE_NAME]: 'refresh-secret-1' },
    } as unknown as Request;

    const body = await controller.refresh(req, res);

    expect(refreshMock).toHaveBeenCalledWith('refresh-secret-1');
    expect(body).toEqual({
      accessToken: 'access-2',
      tokenType: 'Bearer',
      expiresIn: 900,
    });
    expect('refreshToken' in body).toBe(false);
    expect(cookie).toHaveBeenCalledWith(
      REFRESH_COOKIE_NAME,
      'refresh-secret-2',
      expect.objectContaining({ httpOnly: true, path: '/auth' }),
    );
  });

  it('refresh limpa o cookie HttpOnly quando ocorre erro ou detecção de reuso', async () => {
    const refreshMock = vi
      .fn()
      .mockRejectedValue(new UnauthorizedException('Sessão revogada'));
    const controller = new AuthController({
      refresh: refreshMock,
    } as unknown as AuthService);
    const { res, clearCookie } = makeResponseMock();

    const req = {
      cookies: { [REFRESH_COOKIE_NAME]: 'reused-refresh-token' },
    } as unknown as Request;

    await expect(controller.refresh(req, res)).rejects.toThrow(
      UnauthorizedException,
    );
    expect(clearCookie).toHaveBeenCalledWith(
      REFRESH_COOKIE_NAME,
      expect.objectContaining({ httpOnly: true, path: '/auth' }),
    );
  });

  it('logout revoga a sessão no serviço e limpa o cookie HttpOnly', async () => {
    const logoutMock = vi.fn().mockResolvedValue(undefined);
    const controller = new AuthController({
      logout: logoutMock,
    } as unknown as AuthService);
    const { res, clearCookie } = makeResponseMock();

    const req = { user: { id: MOCK_USER.id } } as AuthenticatedRequest;
    await controller.logout(req, res);

    expect(logoutMock).toHaveBeenCalledWith(MOCK_USER.id);
    expect(clearCookie).toHaveBeenCalledWith(
      REFRESH_COOKIE_NAME,
      expect.objectContaining({ httpOnly: true, path: '/auth' }),
    );
  });
});
