import { Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import type { UserRole } from '@prisma/client';
import type { Request } from 'express';

export interface AuthenticatedUser {
  id: string;
  organizationId: string;
  role: UserRole;
}

export type AuthenticatedRequest = Request & { user: AuthenticatedUser };

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {}
