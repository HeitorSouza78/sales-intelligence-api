import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import {
  ActionItemType,
  BotStatus,
  MeetingStatus,
  UserRole,
} from '@prisma/client';
import type { Server, Socket } from 'socket.io';
import type { JwtPayload } from '../auth/auth.constants.js';
import type {
  CoachingRewriteDto,
  DealHealthDto,
  HandoffAuditDto,
  MeetingAnalysisType,
  ObjectionItemDto,
  ScorecardCriterionResultDto,
  TalkMetricsDto,
  TranscriptSegmentDto,
  WhatsappKitDto,
} from './dto/aws-webhook.dto.js';

export interface AnalyzedActionItemPayload {
  type: ActionItemType;
  description: string;
  timestampSeconds?: number | null;
}

export interface MeetingAnalyzedEvent {
  meetingId: string;
  status: MeetingStatus;
  complianceScore: number;
  type: MeetingAnalysisType | null;
  notes: string | null;
  actionItems: AnalyzedActionItemPayload[];
  audioUrl?: string;
  scorecardResults?: ScorecardCriterionResultDto[];
  objections?: ObjectionItemDto[];
  transcriptSegments?: TranscriptSegmentDto[];
  talkMetrics?: TalkMetricsDto;
  dealHealth?: DealHealthDto;
  coachingRewrites?: CoachingRewriteDto[];
  handoffAudit?: HandoffAuditDto;
  whatsappKit?: WhatsappKitDto;
}

export interface MeetingBotStatusEvent {
  meetingId: string;
  botStatus: BotStatus;
  status: MeetingStatus;
}

interface SocketData {
  userId: string;
  organizationId?: string;
  role?: UserRole;
  expiryTimer?: NodeJS.Timeout;
}

export function userRoom(userId: string): string {
  return `user:${userId}`;
}

export function orgManagersRoom(organizationId: string): string {
  return `org:${organizationId}:managers`;
}

const DEFAULT_WS_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:3000',
  'https://sales-intelligence-web-delta.vercel.app',
];

export function extractHandshakeToken(socket: Socket): string | null {
  const authToken: unknown = socket.handshake.auth?.token;
  if (typeof authToken === 'string' && authToken.length > 0) {
    return authToken.replace(/^Bearer\s+/i, '');
  }
  const header = socket.handshake.headers?.authorization;
  if (typeof header === 'string' && /^Bearer\s+/i.test(header)) {
    return header.replace(/^Bearer\s+/i, '');
  }
  return null;
}

export interface CaseAnalysisCompletedEvent {
  caseId: string;
  analysisId: string;
  status: 'COMPLETED' | 'FAILED';
  anchoredCount: number;
  discardedUnanchoredCount: number;
  errorMessage?: string;
}

@WebSocketGateway({
  cors: {
    origin: process.env.CORS_ORIGIN
      ? process.env.CORS_ORIGIN.split(',')
          .map((origin) => origin.trim())
          .filter(Boolean)
      : DEFAULT_WS_ORIGINS,
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: true,
  },
})
export class MeetingsGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(MeetingsGateway.name);

  @WebSocketServer()
  private readonly server: Server;

  constructor(private readonly jwtService: JwtService) {}

  afterInit(server: Server): void {
    server.use((socket, next) => {
      void this.authenticate(socket)
        .then(() => next())
        .catch(() => {
          this.logger.warn(`Handshake WebSocket rejeitado: ${socket.id}`);
          next(new Error('Unauthorized'));
        });
    });
  }

  async authenticate(socket: Socket): Promise<void> {
    const token = extractHandshakeToken(socket);
    if (!token) throw new Error('missing token');

    const payload = await this.jwtService.verifyAsync<
      JwtPayload & { exp?: number }
    >(token);
    if (payload.type !== 'access' || !payload.sub) {
      throw new Error('invalid token type');
    }

    const data = socket.data as SocketData;
    data.userId = payload.sub;
    data.organizationId = payload.orgId;
    data.role = payload.role;

    if (payload.exp) {
      const msUntilExpiry = payload.exp * 1000 - Date.now();
      data.expiryTimer = setTimeout(
        () => socket.disconnect(true),
        Math.max(msUntilExpiry, 0),
      );
    }
  }

  async handleConnection(client: Socket): Promise<void> {
    const { userId, organizationId, role } = client.data as SocketData;
    if (!userId) {
      client.disconnect(true);
      return;
    }

    await client.join(userRoom(userId));
    if (role === UserRole.MANAGER && organizationId) {
      await client.join(orgManagersRoom(organizationId));
    }

    this.logger.log(
      `WebSocket conectado: socket=${client.id} userId=${userId} role=${role ?? 'unknown'}`,
    );
  }

  handleDisconnect(client: Socket): void {
    const data = client.data as Partial<SocketData>;
    if (data.expiryTimer) clearTimeout(data.expiryTimer);
    this.logger.log(`WebSocket desconectado: socket=${client.id}`);
  }

  /**
   * Emite o resultado da análise para o vendedor dono da reunião E para a sala
   * de gestores da mesma organização (sem vazar dados entre organizações).
   */
  emitMeetingAnalyzed(
    ownerUserId: string,
    organizationId: string,
    payload: MeetingAnalyzedEvent,
  ): void {
    const targets = [userRoom(ownerUserId), orgManagersRoom(organizationId)];
    this.server.to(targets).emit('meeting.analyzed', payload);
    this.logger.log(
      `Evento 'meeting.analyzed' emitido para userId=${ownerUserId} orgId=${organizationId} meetingId=${payload.meetingId}`,
    );
  }

  emitBotStatus(
    ownerUserId: string,
    organizationId: string,
    payload: MeetingBotStatusEvent,
  ): void {
    const targets = [userRoom(ownerUserId), orgManagersRoom(organizationId)];
    this.server.to(targets).emit('meeting.bot_status', payload);
    this.logger.log(
      `Evento 'meeting.bot_status' emitido para userId=${ownerUserId} orgId=${organizationId} meetingId=${payload.meetingId} botStatus=${payload.botStatus}`,
    );
  }

  emitCaseAnalysisCompleted(
    actorUserId: string,
    organizationId: string,
    payload: CaseAnalysisCompletedEvent,
  ): void {
    const targets = [userRoom(actorUserId), orgManagersRoom(organizationId)];
    this.server.to(targets).emit('case.analysis_completed', payload);
    this.logger.log(
      `Evento 'case.analysis_completed' emitido para userId=${actorUserId} orgId=${organizationId} caseId=${payload.caseId} analysisId=${payload.analysisId} status=${payload.status}`,
    );
  }
}
