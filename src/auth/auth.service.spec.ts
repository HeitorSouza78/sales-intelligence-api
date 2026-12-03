import {
  BadRequestException,
  ConflictException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Plan, Prisma, UserRole } from '@prisma/client';
import { vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service.js';
import { PUBLIC_USER_SELECT } from './auth.constants.js';
import { AuthService, hashInviteToken } from './auth.service.js';

const USER_ID = 'a1a1a1a1-0000-4000-8000-000000000001';
const ORG_ID = '00000000-0000-4000-8000-000000000001';
const ACCESS_SECRET = 'access-secret-test-0123456789';
const REFRESH_SECRET = 'refresh-secret-test-9876543210';

type OrgRow = { id: string; name: string; plan: Plan };
type InviteRow = {
  id: string;
  organizationId: string;
  email: string;
  role: UserRole;
  tokenHash: string;
  expiresAt: Date;
  acceptedAt: Date | null;
};
type UserRow = {
  id: string;
  organizationId: string;
  name: string;
  email: string;
  role: UserRole;
  plan: Plan;
  createdAt: Date;
  passwordHash: string;
  refreshTokenHash: string | null;
};

function createInMemoryPrisma() {
  const orgs = new Map<string, OrgRow>();
  const invites = new Map<string, InviteRow>();
  const users = new Map<string, UserRow>();
  let userSeq = 0;

  const pick = (row: UserRow, select?: Record<string, unknown>) => {
    const org = orgs.get(row.organizationId) ?? {
      id: row.organizationId,
      name: 'Workspace',
      plan: row.plan,
    };
    const full = { ...row, organization: org };
    if (!select) return full;
    return Object.fromEntries(
      Object.keys(select)
        .filter((k) => select[k])
        .map((k) => [k, full[k as keyof typeof full]]),
    );
  };

  const createMock = vi.fn(
    async ({
      data,
      select,
    }: {
      data: Partial<UserRow>;
      select?: Record<string, unknown>;
    }) => {
      if ([...users.values()].some((u) => u.email === data.email)) {
        throw new Prisma.PrismaClientKnownRequestError('Unique constraint', {
          code: 'P2002',
          clientVersion: 'test',
        });
      }
      userSeq += 1;
      const id = userSeq === 1 ? USER_ID : `a1a1a1a1-0000-4000-8000-00000000000${userSeq}`;
      const row: UserRow = {
        id,
        organizationId: data.organizationId ?? ORG_ID,
        role: data.role ?? UserRole.MANAGER,
        plan: data.plan ?? Plan.BASIC,
        createdAt: new Date(),
        refreshTokenHash: null,
        name: data.name!,
        email: data.email!,
        passwordHash: data.passwordHash!,
      };
      users.set(row.id, row);
      return pick(row, select);
    },
  );

  const client = {
    organization: {
      create: vi.fn(async ({ data }: { data: { name: string; plan: Plan } }) => {
        const org: OrgRow = { id: ORG_ID, name: data.name, plan: data.plan };
        orgs.set(org.id, org);
        return org;
      }),
    },
    organizationInvite: {
      findUnique: vi.fn(
        async ({ where }: { where: { tokenHash: string } }) => {
          const inv = [...invites.values()].find(
            (i) => i.tokenHash === where.tokenHash,
          );
          if (!inv) return null;
          return {
            ...inv,
            organization: orgs.get(inv.organizationId) ?? {
              id: inv.organizationId,
              name: 'Org Convidada',
              plan: Plan.ENTERPRISE,
            },
          };
        },
      ),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: { acceptedAt: Date };
        }) => {
          const inv = invites.get(where.id)!;
          inv.acceptedAt = data.acceptedAt;
          return inv;
        },
      ),
    },
    user: {
      create: createMock,
      findUnique: vi.fn(
        async ({
          where,
          select,
        }: {
          where: { id?: string; email?: string };
          select?: Record<string, unknown>;
        }) => {
          const row = where.id
            ? users.get(where.id)
            : [...users.values()].find((u) => u.email === where.email);
          return row ? pick(row, select) : null;
        },
      ),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<UserRow>;
        }) => {
          const row = users.get(where.id)!;
          Object.assign(row, data);
          return row;
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string; refreshTokenHash?: string };
          data: Partial<UserRow>;
        }) => {
          const row = users.get(where.id);
          if (!row) return { count: 0 };
          if (
            where.refreshTokenHash !== undefined &&
            row.refreshTokenHash !== where.refreshTokenHash
          ) {
            return { count: 0 };
          }
          Object.assign(row, data);
          return { count: 1 };
        },
      ),
    },
    $transaction: vi.fn(
      async (cb: (tx: typeof client) => Promise<unknown>) => cb(client),
    ),
  };

  return {
    prisma: client as unknown as PrismaService,
    users,
    orgs,
    invites,
    createMock,
  };
}

function createAuthService() {
  const { prisma, users, orgs, invites, createMock } = createInMemoryPrisma();
  const jwt = new JwtService({ secret: ACCESS_SECRET });
  const config = {
    get: (k: string) => (k === 'JWT_SECRET' ? ACCESS_SECRET : undefined),
    getOrThrow: (k: string) =>
      k === 'JWT_REFRESH_SECRET' ? REFRESH_SECRET : ACCESS_SECRET,
  } as unknown as ConfigService;
  return {
    service: new AuthService(prisma, jwt, config),
    users,
    orgs,
    invites,
    jwt,
    createMock,
  };
}

const VALID = {
  name: 'Ana',
  email: 'ana@empresa.com',
  password: 'SenhaForte123',
};

describe('AuthService', () => {
  it('register padrão: cria Organization + User como MANAGER e NUNCA vaza hashes', async () => {
    const { service, users, createMock } = createAuthService();
    const res = await service.register({
      ...VALID,
      organizationName: 'Acme Vendas',
    });

    const json = JSON.stringify(res);
    expect(json).not.toContain('passwordHash');
    expect(json).not.toContain('refreshTokenHash');
    expect(json).not.toContain('$argon2');
    expect(res.user.role).toBe(UserRole.MANAGER);
    expect(res.user.organization.name).toBe('Acme Vendas');
    expect(res.user.plan).toBe('BASIC');
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ select: PUBLIC_USER_SELECT }),
    );

    const stored = users.get(USER_ID)!;
    expect(stored.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(stored.refreshTokenHash?.startsWith('$argon2id$')).toBe(true);
  });

  it('register com convite: aceita token válido, associa à organização com papel do convite e bloqueia reuso/expirado', async () => {
    const { service, orgs, invites } = createAuthService();
    const orgId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    orgs.set(orgId, { id: orgId, name: 'Time Alpha', plan: Plan.ENTERPRISE });

    const rawToken = 'valid-invite-token-1234567890abcdef';
    invites.set('inv-1', {
      id: 'inv-1',
      organizationId: orgId,
      email: 'vendedor@alpha.com',
      role: UserRole.SELLER,
      tokenHash: hashInviteToken(rawToken),
      expiresAt: new Date(Date.now() + 86400000),
      acceptedAt: null,
    });

    const joined = await service.register({
      name: 'Carlos',
      email: 'vendedor@alpha.com',
      password: 'SenhaForte123',
      inviteToken: rawToken,
    });

    expect(joined.user.organizationId).toBe(orgId);
    expect(joined.user.role).toBe(UserRole.SELLER);
    expect(joined.user.plan).toBe(Plan.ENTERPRISE);
    expect(invites.get('inv-1')?.acceptedAt).not.toBeNull();

    // Reutilizar convite já aceito -> BadRequestException
    await expect(
      service.register({
        name: 'Outro',
        email: 'vendedor@alpha.com',
        password: 'SenhaForte123',
        inviteToken: rawToken,
      }),
    ).rejects.toThrow(BadRequestException);

    // Convite expirado -> BadRequestException
    const expiredToken = 'expired-invite-token-1234567890abcd';
    invites.set('inv-2', {
      id: 'inv-2',
      organizationId: orgId,
      email: 'expirado@alpha.com',
      role: UserRole.SELLER,
      tokenHash: hashInviteToken(expiredToken),
      expiresAt: new Date(Date.now() - 1000),
      acceptedAt: null,
    });
    await expect(
      service.register({
        name: 'Expirado',
        email: 'expirado@alpha.com',
        password: 'SenhaForte123',
        inviteToken: expiredToken,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('register: e-mail duplicado => 409 ConflictException', async () => {
    const { service } = createAuthService();
    await service.register(VALID);
    await expect(service.register(VALID)).rejects.toThrow(ConflictException);
  });

  it('login: credenciais corretas retornam access token com orgId e role', async () => {
    const { service, jwt } = createAuthService();
    await service.register(VALID);
    const res = await service.login({
      email: VALID.email,
      password: VALID.password,
    });

    const payload = jwt.decode<{
      sub: string;
      type: string;
      orgId: string;
      role: UserRole;
      exp: number;
      iat: number;
    }>(res.accessToken);
    expect(payload.sub).toBe(USER_ID);
    expect(payload.type).toBe('access');
    expect(payload.orgId).toBe(ORG_ID);
    expect(payload.role).toBe(UserRole.MANAGER);
    expect(payload.exp - payload.iat).toBe(15 * 60);
  });

  it('login: senha errada e e-mail inexistente retornam a mesma mensagem 401', async () => {
    const { service } = createAuthService();
    await service.register(VALID);

    await expect(
      service.login({ email: VALID.email, password: 'Errada123' }),
    ).rejects.toThrow(new UnauthorizedException('Credenciais inválidas'));
    await expect(
      service.login({ email: 'nao@existe.com', password: 'Errada123' }),
    ).rejects.toThrow(new UnauthorizedException('Credenciais inválidas'));
  });

  it('login: usuário legado com hash inválido não quebra (retorna 401)', async () => {
    const { service, users } = createAuthService();
    await service.register(VALID);
    users.get(USER_ID)!.passwordHash = 'mvp-demo-only';
    await expect(
      service.login({ email: VALID.email, password: 'x' }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('refresh: rotaciona o token; reuso do token antigo revoga a sessão', async () => {
    const { service, users } = createAuthService();
    const { refreshToken: first } = await service.register(VALID);

    const rotated = await service.refresh(first);
    expect(rotated.refreshToken).not.toBe(first);

    await expect(service.refresh(first)).rejects.toThrow(UnauthorizedException);
    expect(users.get(USER_ID)!.refreshTokenHash).toBeNull();
    await expect(service.refresh(rotated.refreshToken)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('refresh: access token não pode ser usado como refresh token', async () => {
    const { service } = createAuthService();
    const { accessToken } = await service.register(VALID);
    await expect(service.refresh(accessToken)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('logout: invalida o refresh token', async () => {
    const { service } = createAuthService();
    const { refreshToken } = await service.register(VALID);
    await service.logout(USER_ID);
    await expect(service.refresh(refreshToken)).rejects.toThrow(
      UnauthorizedException,
    );
  });
});
