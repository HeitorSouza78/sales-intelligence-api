import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { JwtPayload } from './auth.constants.js';
import type { AuthenticatedUser } from './jwt-auth.guard.js';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(config: ConfigService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.getOrThrow<string>('JWT_SECRET'),
      algorithms: ['HS256'],
    });
  }

  validate(payload: JwtPayload): AuthenticatedUser {
    // Só Access Tokens com contexto organizacional (orgId + role) são aceitos.
    if (
      !payload?.sub ||
      payload.type !== 'access' ||
      !payload.orgId ||
      !payload.role
    ) {
      throw new UnauthorizedException('Token JWT inválido');
    }
    return {
      id: payload.sub,
      organizationId: payload.orgId,
      role: payload.role,
    };
  }
}
