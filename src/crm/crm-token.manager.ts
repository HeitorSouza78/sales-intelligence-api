import {
  Injectable,
  InternalServerErrorException,
  Logger,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CrmConnectionStatus, CrmProvider } from '@prisma/client';
import {
  decryptWebhookSecret,
  encryptWebhookSecret,
  parseEncryptionKey,
} from '../integrations/secret-crypto.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { CrmFetchFn } from './adapters/pipedrive.adapter.js';

const REFRESH_BUFFER_MS = 5 * 60 * 1000; // 5 minutos

interface PipedriveRefreshResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  api_domain?: string;
  error?: string;
  error_description?: string;
}

export interface ResolvedCrmCredentials {
  connectionId: string;
  organizationId: string;
  provider: CrmProvider;
  accessToken: string;
  apiDomain: string;
  dryRun: boolean;
}

@Injectable()
export class CrmTokenManager {
  private readonly logger = new Logger(CrmTokenManager.name);
  private readonly encryptionKey: Buffer;
  private readonly pipedriveClientId: string;
  private readonly pipedriveClientSecret: string;
  private readonly fetchFn: CrmFetchFn;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() config?: ConfigService,
    @Optional()
    options?: {
      fetchFn?: CrmFetchFn;
      encryptionKey?: string;
      pipedriveClientId?: string;
      pipedriveClientSecret?: string;
    },
  ) {
    const rawKey =
      options?.encryptionKey ??
      config?.get<string>('WEBHOOK_ENCRYPTION_KEY') ??
      process.env.WEBHOOK_ENCRYPTION_KEY;
    this.encryptionKey = parseEncryptionKey(rawKey);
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
    this.fetchFn = options?.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  encryptToken(plain: string): string {
    return encryptWebhookSecret(plain, this.encryptionKey);
  }

  decryptToken(stored: string): string {
    return decryptWebhookSecret(stored, this.encryptionKey);
  }

  /**
   * Retorna credenciais válidas de uma conexão CRM.
   * Se o accessToken do Pipedrive estiver dentro de 5 min de expirar,
   * adquire um lock `FOR UPDATE` na linha da conexão dentro de transação
   * (double-check locking) para evitar race condition no refresh OAuth.
   */
  async resolveCredentials(
    connectionId: string,
  ): Promise<ResolvedCrmCredentials> {
    const conn = await this.prisma.crmConnection.findUnique({
      where: { id: connectionId },
    });

    if (!conn || conn.status === CrmConnectionStatus.DISCONNECTED) {
      throw new InternalServerErrorException(
        'Conexão CRM não encontrada ou desconectada.',
      );
    }

    if (conn.provider === CrmProvider.MOCK) {
      return {
        connectionId: conn.id,
        organizationId: conn.organizationId,
        provider: conn.provider,
        accessToken: 'mock-access-token',
        apiDomain: conn.apiDomain || 'https://mock.crm.local',
        dryRun: conn.dryRun,
      };
    }

    const nowMs = Date.now();
    const needsRefresh =
      conn.provider === CrmProvider.PIPEDRIVE &&
      Boolean(conn.refreshTokenEncrypted) &&
      (!conn.tokenExpiresAt ||
        conn.tokenExpiresAt.getTime() - nowMs <= REFRESH_BUFFER_MS);

    if (!needsRefresh) {
      if (!conn.accessTokenEncrypted) {
        throw new InternalServerErrorException(
          'Token de acesso do CRM ausente. Reconecte o CRM.',
        );
      }
      return {
        connectionId: conn.id,
        organizationId: conn.organizationId,
        provider: conn.provider,
        accessToken: this.decryptToken(conn.accessTokenEncrypted),
        apiDomain: conn.apiDomain || 'https://api.pipedrive.com',
        dryRun: conn.dryRun,
      };
    }

    return this.refreshUnderLock(connectionId);
  }

  private async refreshUnderLock(
    connectionId: string,
  ): Promise<ResolvedCrmCredentials> {
    return this.prisma.$transaction(async (tx) => {
      // Lock exclusivo na linha da conexão para impedir refresh concorrente
      await tx.$queryRaw`
        SELECT "id" FROM "crm_connections"
        WHERE "id" = ${connectionId}::uuid
        FOR UPDATE
      `;

      const fresh = await tx.crmConnection.findUnique({
        where: { id: connectionId },
      });

      if (!fresh || fresh.status === CrmConnectionStatus.DISCONNECTED) {
        throw new InternalServerErrorException(
          'Conexão CRM indisponível durante renovação de token.',
        );
      }

      // Double-check locking: outro worker pode já ter renovado enquanto aguardávamos o lock
      if (
        fresh.accessTokenEncrypted &&
        fresh.tokenExpiresAt &&
        fresh.tokenExpiresAt.getTime() - Date.now() > REFRESH_BUFFER_MS
      ) {
        return {
          connectionId: fresh.id,
          organizationId: fresh.organizationId,
          provider: fresh.provider,
          accessToken: this.decryptToken(fresh.accessTokenEncrypted),
          apiDomain: fresh.apiDomain || 'https://api.pipedrive.com',
          dryRun: fresh.dryRun,
        };
      }

      if (!fresh.refreshTokenEncrypted) {
        throw new InternalServerErrorException(
          'Refresh token do Pipedrive ausente. Reconecte a integração.',
        );
      }
      if (!this.pipedriveClientId || !this.pipedriveClientSecret) {
        throw new InternalServerErrorException(
          'Credenciais OAuth do Pipedrive não configuradas no ambiente.',
        );
      }

      const plainRefreshToken = this.decryptToken(fresh.refreshTokenEncrypted);
      const basicAuth = Buffer.from(
        `${this.pipedriveClientId}:${this.pipedriveClientSecret}`,
        'utf8',
      ).toString('base64');

      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: plainRefreshToken,
      });

      const res = await this.fetchFn('https://oauth.pipedrive.com/oauth/token', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basicAuth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
        signal: AbortSignal.timeout(10_000),
      });

      const data = (await res.json()) as PipedriveRefreshResponse;
      if (!res.ok || !data.access_token) {
        const reason =
          data.error_description || data.error || `HTTP ${res.status}`;
        await tx.crmConnection.update({
          where: { id: fresh.id },
          data: {
            status: CrmConnectionStatus.ERROR,
            lastError: `Falha ao renovar token OAuth: ${reason}`.slice(0, 400),
          },
        });
        throw new InternalServerErrorException(
          `Não foi possível renovar o token do Pipedrive: ${reason}`,
        );
      }

      const nextExpiresAt = new Date(
        Date.now() + Math.max(60, data.expires_in ?? 3600) * 1000,
      );
      const nextApiDomain = data.api_domain || fresh.apiDomain || 'https://api.pipedrive.com';

      await tx.crmConnection.update({
        where: { id: fresh.id },
        data: {
          status: CrmConnectionStatus.CONNECTED,
          accessTokenEncrypted: this.encryptToken(data.access_token),
          ...(data.refresh_token
            ? { refreshTokenEncrypted: this.encryptToken(data.refresh_token) }
            : {}),
          tokenExpiresAt: nextExpiresAt,
          apiDomain: nextApiDomain,
          lastError: null,
        },
      });

      this.logger.log(
        `[CRM OAuth] Token do Pipedrive renovado sob lock para connectionId=${fresh.id}`,
      );

      return {
        connectionId: fresh.id,
        organizationId: fresh.organizationId,
        provider: fresh.provider,
        accessToken: data.access_token,
        apiDomain: nextApiDomain,
        dryRun: fresh.dryRun,
      };
    });
  }
}
