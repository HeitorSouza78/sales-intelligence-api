import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  CrmConnectionStatus,
  CrmProvider,
  Prisma,
} from '@prisma/client';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard.js';
import { QuotaService } from '../billing/quota.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type {
  CrmAdapter,
  CrmDealSummary,
  CrmExecutionContext,
  CrmFieldMapping,
  CrmStageOption,
} from './adapters/crm-adapter.interface.js';
import { MockCrmAdapter } from './adapters/mock-crm.adapter.js';
import {
  type CrmFetchFn,
  PipedriveAdapter,
} from './adapters/pipedrive.adapter.js';
import { CrmTokenManager } from './crm-token.manager.js';
import type { ConnectMockCrmDto, UpdateCrmConnectionDto } from './dto/crm.dto.js';

interface PipedriveOAuthStatePayload {
  sub: string;
  orgId: string;
  purpose: 'pipedrive_oauth';
}

interface PipedriveTokenExchangeResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  api_domain?: string;
  error?: string;
  error_description?: string;
}

export interface SanitizedCrmConnection {
  id: string;
  provider: CrmProvider;
  status: CrmConnectionStatus;
  accountLabel: string | null;
  apiDomain: string | null;
  fieldMapping: CrmFieldMapping | null;
  dryRun: boolean;
  lastSyncedAt: Date | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CrmConnectionStatusResponse {
  connected: boolean;
  pipedriveConfigured: boolean;
  connection: SanitizedCrmConnection | null;
  supportedProviders: Array<{
    provider: CrmProvider;
    name: string;
    available: boolean;
    comingSoon?: boolean;
    description: string;
  }>;
}

function parseFieldMapping(
  raw: Prisma.JsonValue | null | undefined,
): CrmFieldMapping | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as unknown as CrmFieldMapping;
}

@Injectable()
export class CrmService {
  private readonly logger = new Logger(CrmService.name);
  private readonly pipedriveClientId: string;
  private readonly pipedriveClientSecret: string;
  private readonly pipedriveRedirectUri: string;
  private readonly frontendUrl: string;
  private readonly jwtSecret: string;
  private readonly fetchFn: CrmFetchFn;
  private readonly adapters: Map<CrmProvider, CrmAdapter>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly tokenManager: CrmTokenManager,
    private readonly jwtService: JwtService,
    @Optional() private readonly quotaService?: QuotaService,
    @Optional() config?: ConfigService,
    @Optional()
    options?: {
      fetchFn?: CrmFetchFn;
      pipedriveClientId?: string;
      pipedriveClientSecret?: string;
      pipedriveRedirectUri?: string;
      frontendUrl?: string;
      jwtSecret?: string;
    },
  ) {
    this.pipedriveClientId =
      options?.pipedriveClientId ??
      config?.get<string>('PIPEDRIVE_CLIENT_ID') ??
      process.env.PIPEDRIVE_CLIENT_ID ??
      '';
    this.pipedriveClientSecret =
      options?.pipedriveClientSecret ??
      config?.get<string>('PIPEDRIVE_CLIENT_SECRET') ??
      process.env.PIPEDRIVE_CLIENT_SECRET ??
      '';
    this.pipedriveRedirectUri =
      options?.pipedriveRedirectUri ??
      config?.get<string>('PIPEDRIVE_REDIRECT_URI') ??
      process.env.PIPEDRIVE_REDIRECT_URI ??
      '';
    this.frontendUrl = (
      options?.frontendUrl ??
      config?.get<string>('FRONTEND_URL') ??
      process.env.FRONTEND_URL ??
      'http://localhost:5173'
    ).replace(/\/+$/, '');
    this.jwtSecret =
      options?.jwtSecret ??
      config?.get<string>('JWT_SECRET') ??
      process.env.JWT_SECRET ??
      'dev-secret';
    this.fetchFn = options?.fetchFn ?? globalThis.fetch.bind(globalThis);

    this.adapters = new Map<CrmProvider, CrmAdapter>([
      [CrmProvider.PIPEDRIVE, new PipedriveAdapter({ fetchFn: this.fetchFn })],
      [CrmProvider.MOCK, new MockCrmAdapter()],
    ]);
  }

  getAdapter(provider: CrmProvider): CrmAdapter {
    const adapter = this.adapters.get(provider);
    if (!adapter) {
      throw new BadRequestException(
        `Provedor de CRM ${provider} ainda não está disponível.`,
      );
    }
    return adapter;
  }

  private isPipedriveConfigured(): boolean {
    return Boolean(
      this.pipedriveClientId &&
        this.pipedriveClientSecret &&
        this.pipedriveRedirectUri,
    );
  }

  private sanitize(conn: {
    id: string;
    provider: CrmProvider;
    status: CrmConnectionStatus;
    accountLabel: string | null;
    apiDomain: string | null;
    fieldMapping: Prisma.JsonValue | null;
    dryRun: boolean;
    lastSyncedAt: Date | null;
    lastError: string | null;
    createdAt: Date;
    updatedAt: Date;
  }): SanitizedCrmConnection {
    return {
      id: conn.id,
      provider: conn.provider,
      status: conn.status,
      accountLabel: conn.accountLabel,
      apiDomain: conn.apiDomain,
      fieldMapping: parseFieldMapping(conn.fieldMapping),
      dryRun: conn.dryRun,
      lastSyncedAt: conn.lastSyncedAt,
      lastError: conn.lastError,
      createdAt: conn.createdAt,
      updatedAt: conn.updatedAt,
    };
  }

  async getActiveConnectionRecord(organizationId: string) {
    const connections = await this.prisma.crmConnection.findMany({
      where: {
        organizationId,
        status: { not: CrmConnectionStatus.DISCONNECTED },
      },
      orderBy: { updatedAt: 'desc' },
    });

    if (connections.length === 0) return null;
    // Prioriza conexão real (Pipedrive) sobre Mock se ambas existirem
    return (
      connections.find((c) => c.provider === CrmProvider.PIPEDRIVE) ??
      connections[0]
    );
  }

  async getConnectionStatus(
    organizationId: string,
  ): Promise<CrmConnectionStatusResponse> {
    const active = await this.getActiveConnectionRecord(organizationId);

    return {
      connected: Boolean(active && active.status === CrmConnectionStatus.CONNECTED),
      pipedriveConfigured: this.isPipedriveConfigured(),
      connection: active ? this.sanitize(active) : null,
      supportedProviders: [
        {
          provider: CrmProvider.PIPEDRIVE,
          name: 'Pipedrive CRM',
          available: true,
          description:
            'Sincronize notas estruturadas, tarefas de follow-up e movimentação de funil via OAuth 2.0 oficial.',
        },
        {
          provider: CrmProvider.MOCK,
          name: 'CRM Demo / Sandbox',
          available: true,
          description:
            'Ambiente realista com negócios e funil B2B em português para demonstração, QA e testes sem conta externa.',
        },
        {
          provider: CrmProvider.RD_STATION,
          name: 'RD Station CRM',
          available: false,
          comingSoon: true,
          description:
            'Conector nativo para RD Station CRM em desenvolvimento (mesma camada de aprovação 1-toque e Undo).',
        },
      ],
    };
  }

  async getPipedriveAuthUrl(
    actor: AuthenticatedUser,
  ): Promise<{ authUrl: string }> {
    await this.quotaService?.assertCanUseCrmSync(actor.organizationId);

    if (!this.isPipedriveConfigured()) {
      throw new ServiceUnavailableException(
        'OAuth do Pipedrive não configurado neste ambiente. Defina PIPEDRIVE_CLIENT_ID, PIPEDRIVE_CLIENT_SECRET e PIPEDRIVE_REDIRECT_URI no Render (ou use o CRM Demo / Sandbox para testar agora).',
      );
    }

    const payload: PipedriveOAuthStatePayload = {
      sub: actor.id,
      orgId: actor.organizationId,
      purpose: 'pipedrive_oauth',
    };

    const state = await this.jwtService.signAsync(payload, {
      secret: this.jwtSecret,
      expiresIn: '10m',
    });

    const params = new URLSearchParams({
      client_id: this.pipedriveClientId,
      redirect_uri: this.pipedriveRedirectUri,
      state,
    });

    return {
      authUrl: `https://oauth.pipedrive.com/oauth/authorize?${params.toString()}`,
    };
  }

  async handlePipedriveCallback(
    code: string | undefined,
    state: string | undefined,
  ): Promise<string> {
    if (!code || !state) {
      return `${this.frontendUrl}/integrations?crm=error&reason=missing_params`;
    }

    let decoded: PipedriveOAuthStatePayload;
    try {
      decoded = await this.jwtService.verifyAsync<PipedriveOAuthStatePayload>(
        state,
        { secret: this.jwtSecret },
      );
      if (decoded.purpose !== 'pipedrive_oauth' || !decoded.orgId) {
        throw new Error('Invalid purpose');
      }
    } catch {
      return `${this.frontendUrl}/integrations?crm=error&reason=invalid_state`;
    }

    if (!this.isPipedriveConfigured()) {
      return `${this.frontendUrl}/integrations?crm=error&reason=not_configured`;
    }

    const basicAuth = Buffer.from(
      `${this.pipedriveClientId}:${this.pipedriveClientSecret}`,
      'utf8',
    ).toString('base64');

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.pipedriveRedirectUri,
    });

    const res = await this.fetchFn('https://oauth.pipedrive.com/oauth/token', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basicAuth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(12_000),
    });

    const data = (await res.json()) as PipedriveTokenExchangeResponse;
    if (!res.ok || !data.access_token || !data.refresh_token) {
      this.logger.warn(
        `Falha ao trocar código OAuth do Pipedrive: ${data.error_description ?? data.error ?? res.status}`,
      );
      return `${this.frontendUrl}/integrations?crm=error&reason=token_exchange_failed`;
    }

    const apiDomain = data.api_domain || 'https://api.pipedrive.com';
    const tokenExpiresAt = new Date(
      Date.now() + Math.max(60, data.expires_in ?? 3600) * 1000,
    );

    const accountLabel = apiDomain
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/, '');

    await this.prisma.$transaction(async (tx) => {
      // Desconecta eventual conexão MOCK para manter o Pipedrive como principal
      await tx.crmConnection.updateMany({
        where: {
          organizationId: decoded.orgId,
          provider: CrmProvider.MOCK,
        },
        data: { status: CrmConnectionStatus.DISCONNECTED },
      });

      await tx.crmConnection.upsert({
        where: {
          organizationId_provider: {
            organizationId: decoded.orgId,
            provider: CrmProvider.PIPEDRIVE,
          },
        },
        create: {
          organizationId: decoded.orgId,
          provider: CrmProvider.PIPEDRIVE,
          status: CrmConnectionStatus.CONNECTED,
          accountLabel,
          apiDomain,
          accessTokenEncrypted: this.tokenManager.encryptToken(data.access_token!),
          refreshTokenEncrypted: this.tokenManager.encryptToken(
            data.refresh_token!,
          ),
          tokenExpiresAt,
          dryRun: false,
          lastError: null,
        },
        update: {
          status: CrmConnectionStatus.CONNECTED,
          accountLabel,
          apiDomain,
          accessTokenEncrypted: this.tokenManager.encryptToken(data.access_token!),
          refreshTokenEncrypted: this.tokenManager.encryptToken(
            data.refresh_token!,
          ),
          tokenExpiresAt,
          lastError: null,
        },
      });
    });

    return `${this.frontendUrl}/integrations?crm=connected`;
  }

  async connectMock(
    actor: AuthenticatedUser,
    dto: ConnectMockCrmDto,
  ): Promise<SanitizedCrmConnection> {
    const label = dto.accountLabel?.trim() || 'Sandbox Comercial B2B';

    const conn = await this.prisma.crmConnection.upsert({
      where: {
        organizationId_provider: {
          organizationId: actor.organizationId,
          provider: CrmProvider.MOCK,
        },
      },
      create: {
        organizationId: actor.organizationId,
        provider: CrmProvider.MOCK,
        status: CrmConnectionStatus.CONNECTED,
        accountLabel: label,
        apiDomain: 'https://mock.crm.local',
        dryRun: dto.dryRun ?? false,
        fieldMapping: {
          hotStageId: 'stage-4',
          warmStageId: 'stage-3',
          atRiskStageId: 'stage-2',
          defaultActivityType: 'task',
          autoSyncScorecard: true,
        } as Prisma.InputJsonValue,
        lastError: null,
      },
      update: {
        status: CrmConnectionStatus.CONNECTED,
        accountLabel: label,
        ...(dto.dryRun !== undefined ? { dryRun: dto.dryRun } : {}),
        lastError: null,
      },
    });

    return this.sanitize(conn);
  }

  async updateConnection(
    actor: AuthenticatedUser,
    dto: UpdateCrmConnectionDto,
  ): Promise<SanitizedCrmConnection> {
    const active = await this.getActiveConnectionRecord(actor.organizationId);
    if (!active) {
      throw new NotFoundException(
        'Nenhuma conexão CRM ativa encontrada nesta organização.',
      );
    }

    const existingMapping = parseFieldMapping(active.fieldMapping) ?? {};
    const mergedMapping: CrmFieldMapping | undefined = dto.fieldMapping
      ? {
          ...existingMapping,
          ...dto.fieldMapping,
        }
      : undefined;

    const updated = await this.prisma.crmConnection.update({
      where: { id: active.id },
      data: {
        ...(dto.dryRun !== undefined ? { dryRun: dto.dryRun } : {}),
        ...(mergedMapping
          ? { fieldMapping: mergedMapping as Prisma.InputJsonValue }
          : {}),
      },
    });

    return this.sanitize(updated);
  }

  async disconnect(actor: AuthenticatedUser): Promise<{ disconnected: boolean }> {
    await this.prisma.crmConnection.updateMany({
      where: { organizationId: actor.organizationId },
      data: {
        status: CrmConnectionStatus.DISCONNECTED,
        accessTokenEncrypted: null,
        refreshTokenEncrypted: null,
        tokenExpiresAt: null,
        lastError: null,
      },
    });
    return { disconnected: true };
  }

  async buildExecutionContext(connectionId: string): Promise<CrmExecutionContext> {
    return this.tokenManager.resolveCredentials(connectionId);
  }

  async getStages(organizationId: string): Promise<CrmStageOption[]> {
    const active = await this.getActiveConnectionRecord(organizationId);
    if (!active || active.status !== CrmConnectionStatus.CONNECTED) {
      return [];
    }

    const ctx = await this.buildExecutionContext(active.id);
    const adapter = this.getAdapter(active.provider);
    try {
      return await adapter.getPipelinesAndStages(ctx);
    } catch (error) {
      this.logger.warn(
        `Falha ao listar etapas do CRM (${active.provider}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw new InternalServerErrorException(
        'Não foi possível carregar as etapas do funil no CRM conectado.',
      );
    }
  }

  async searchDeals(
    organizationId: string,
    query: { search?: string; email?: string; domain?: string; limit?: number },
  ): Promise<CrmDealSummary[]> {
    const active = await this.getActiveConnectionRecord(organizationId);
    if (!active || active.status !== CrmConnectionStatus.CONNECTED) {
      return [];
    }

    const ctx = await this.buildExecutionContext(active.id);
    const adapter = this.getAdapter(active.provider);
    try {
      return await adapter.searchDeals(ctx, query);
    } catch (error) {
      this.logger.warn(
        `Falha ao buscar negócios no CRM (${active.provider}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw new InternalServerErrorException(
        'Não foi possível consultar os negócios no CRM conectado.',
      );
    }
  }
}
