import { createHash, randomUUID } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Plan, Prisma, SubscriptionStatus, UserRole } from '@prisma/client';
import { TRIAL_DURATION_DAYS } from '../billing/plan-catalog.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  assertPermanentEmailDomain,
  normalizeCanonicalEmail,
} from './email-anti-abuse.js';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  type AuthResponse,
  type AuthTokens,
  type JwtPayload,
  normalizePublicUser,
  PUBLIC_USER_SELECT,
  type PublicUser,
  REFRESH_TOKEN_TTL_SECONDS,
} from './auth.constants.js';
import type { LoginDto, RegisterDto } from './dto/auth.dto.js';
import { LegalDemoSeederService } from '../cases/legal-demo-seeder.service.js';
import { TrialDemoSeederService } from './trial-demo-seeder.service.js';

// Parâmetros recomendados pela OWASP para Argon2id (m=19 MiB, t=2, p=1).
// algorithm: 2 = Algorithm.Argon2id (const enum não é acessível com isolatedModules).
const ARGON2_OPTIONS = {
  algorithm: 2,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;

const INVALID_CREDENTIALS = 'Credenciais inválidas';
const INVALID_SESSION = 'Sessão inválida ou expirada';

export function hashInviteToken(rawToken: string): string {
  return createHash('sha256').update(rawToken.trim()).digest('hex');
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly refreshSecret: string;
  /** Hash "fantasma" usado quando o e-mail não existe, para igualar o tempo de resposta. */
  private readonly dummyHashPromise: Promise<string>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    config: ConfigService,
    @Optional() private readonly trialDemoSeeder?: TrialDemoSeederService,
    @Optional() private readonly legalDemoSeeder?: LegalDemoSeederService,
  ) {
    this.refreshSecret = config.getOrThrow<string>('JWT_REFRESH_SECRET');
    if (this.refreshSecret === config.get<string>('JWT_SECRET')) {
      throw new Error('JWT_REFRESH_SECRET deve ser diferente de JWT_SECRET');
    }
    this.dummyHashPromise = hash(randomUUID(), ARGON2_OPTIONS);
  }

  async register(dto: RegisterDto): Promise<AuthResponse> {
    const normalizedEmail = dto.email.trim().toLowerCase();
    assertPermanentEmailDomain(normalizedEmail);
    const canonicalEmail = normalizeCanonicalEmail(normalizedEmail);
    const passwordHash = await hash(dto.password, ARGON2_OPTIONS);

    let user: PublicUser;
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        if (dto.inviteToken) {
          const tokenHash = hashInviteToken(dto.inviteToken);
          const invite = await tx.organizationInvite.findUnique({
            where: { tokenHash },
            include: {
              organization: { select: { id: true, name: true, plan: true } },
            },
          });

          if (!invite || invite.acceptedAt !== null) {
            throw new BadRequestException(
              'Convite inválido ou já utilizado.',
            );
          }

          if (invite.expiresAt.getTime() <= Date.now()) {
            throw new BadRequestException(
              'Este convite expirou. Solicite um novo ao gestor.',
            );
          }

          if (invite.email.toLowerCase() !== normalizedEmail) {
            throw new BadRequestException(
              'O e-mail informado não corresponde ao convite recebido.',
            );
          }

          const newUser = await tx.user.create({
            data: {
              name: dto.name,
              email: normalizedEmail,
              canonicalEmail,
              passwordHash,
              organizationId: invite.organizationId,
              role: invite.role,
              plan: invite.organization.plan,
            },
            select: PUBLIC_USER_SELECT,
          });

          await tx.organizationInvite.update({
            where: { id: invite.id },
            data: { acceptedAt: new Date() },
          });

          return newUser;
        }

        const orgName =
          dto.organizationName?.trim() || `Workspace de ${dto.name.trim()}`;
        const trialEndsAt = new Date(
          Date.now() + TRIAL_DURATION_DAYS * 24 * 60 * 60 * 1000,
        );

        const org = await tx.organization.create({
          data: {
            name: orgName,
            plan: Plan.TRIAL,
            subscriptionStatus: SubscriptionStatus.TRIALING,
            trialEndsAt,
          },
          select: { id: true, plan: true },
        });

        return tx.user.create({
          data: {
            name: dto.name,
            email: normalizedEmail,
            canonicalEmail,
            passwordHash,
            organizationId: org.id,
            role: UserRole.MANAGER,
            plan: org.plan,
          },
          select: PUBLIC_USER_SELECT,
        });
      });

      user = normalizePublicUser(created);
      if (!dto.inviteToken && this.legalDemoSeeder) {
        await this.legalDemoSeeder
          .seedDemoCaseForOrganization({
            organizationId: user.organizationId,
            userId: user.id,
            reviewerName: user.name,
          })
          .catch((seedErr: unknown) => {
            this.logger.warn(
              `[LegalDemoSeeder] Falha não bloqueante no cadastro orgId=${user.organizationId}: ${
                seedErr instanceof Error ? seedErr.message : String(seedErr)
              }`,
            );
          });
      }
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('E-mail já cadastrado');
      }
      throw error;
    }

    const tokens = await this.issueTokens(
      user.id,
      user.organizationId,
      user.role,
    );
    return { ...tokens, user };
  }

  async login(dto: LoginDto): Promise<AuthResponse> {
    const record = await this.prisma.user.findUnique({
      where: { email: dto.email },
      select: { ...PUBLIC_USER_SELECT, passwordHash: true },
    });

    // Sempre executa um verify (mesmo sem usuário) para não revelar,
    // pelo tempo de resposta, se o e-mail existe (user enumeration).
    const hashToCheck = record?.passwordHash ?? (await this.dummyHashPromise);
    const passwordOk = await this.safeVerify(hashToCheck, dto.password);

    if (!record || !passwordOk) {
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }

    const { passwordHash: _omit, ...rawUser } = record;
    const user = normalizePublicUser(rawUser);
    const tokens = await this.issueTokens(
      user.id,
      user.organizationId,
      user.role,
    );
    return { ...tokens, user };
  }

  /**
   * Rotação de Refresh Token com detecção de reuso:
   * cada refresh token só pode ser usado uma vez. Se um token antigo (já
   * rotacionado) for reapresentado, assumimos roubo e revogamos a sessão.
   */
  async refresh(refreshToken: string): Promise<AuthTokens> {
    let payload: JwtPayload;
    try {
      payload = await this.jwtService.verifyAsync<JwtPayload>(refreshToken, {
        secret: this.refreshSecret,
      });
    } catch {
      throw new UnauthorizedException(INVALID_SESSION);
    }
    if (payload.type !== 'refresh' || !payload.sub) {
      throw new UnauthorizedException(INVALID_SESSION);
    }

    const record = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: { ...PUBLIC_USER_SELECT, refreshTokenHash: true },
    });
    if (!record?.refreshTokenHash) {
      throw new UnauthorizedException(INVALID_SESSION);
    }

    const matches = await this.safeVerify(
      record.refreshTokenHash,
      refreshToken,
    );
    if (!matches) {
      this.logger.warn(
        `Reuso de refresh token detectado para userId=${record.id}. Sessão revogada.`,
      );
      await this.prisma.user.update({
        where: { id: record.id },
        data: { refreshTokenHash: null },
      });
      throw new UnauthorizedException(INVALID_SESSION);
    }

    const { refreshTokenHash: currentHash, ...rawUser } = record;
    const user = normalizePublicUser(rawUser);

    // Compare-and-swap: só rotaciona se o hash ainda for o mesmo que validamos.
    const tokens = await this.issueTokens(
      user.id,
      user.organizationId,
      user.role,
      currentHash,
    );
    return { ...tokens, user };
  }

  async logout(userId: string): Promise<void> {
    await this.prisma.user.updateMany({
      where: { id: userId },
      data: { refreshTokenHash: null },
    });
  }

  async getProfile(userId: string): Promise<PublicUser> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: PUBLIC_USER_SELECT,
    });
    if (!user) {
      throw new UnauthorizedException(INVALID_SESSION);
    }
    return normalizePublicUser(user);
  }

  private async issueTokens(
    userId: string,
    organizationId: string,
    role: UserRole,
    expectedCurrentHash?: string,
  ): Promise<AuthTokens> {
    const accessPayload: JwtPayload = {
      sub: userId,
      type: 'access',
      orgId: organizationId,
      role,
    };
    const refreshPayload: JwtPayload = {
      sub: userId,
      type: 'refresh',
      jti: randomUUID(),
    };

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(accessPayload, {
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      }),
      this.jwtService.signAsync(refreshPayload, {
        secret: this.refreshSecret,
        expiresIn: REFRESH_TOKEN_TTL_SECONDS,
      }),
    ]);

    const refreshTokenHash = await hash(refreshToken, ARGON2_OPTIONS);
    const result = await this.prisma.user.updateMany({
      where: {
        id: userId,
        ...(expectedCurrentHash !== undefined
          ? { refreshTokenHash: expectedCurrentHash }
          : {}),
      },
      data: { refreshTokenHash },
    });
    if (result.count === 0) {
      throw new UnauthorizedException(INVALID_SESSION);
    }

    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    };
  }

  /** verify() lança erro com hashes malformados (ex.: usuários legados do MVP). */
  private async safeVerify(
    storedHash: string,
    plain: string,
  ): Promise<boolean> {
    try {
      return await verify(storedHash, plain);
    } catch {
      return false;
    }
  }
}
