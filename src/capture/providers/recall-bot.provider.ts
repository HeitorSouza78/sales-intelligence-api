import { timingSafeEqual } from 'node:crypto';
import {
  Injectable,
  InternalServerErrorException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BotStatus } from '@prisma/client';
import type {
  DispatchBotProviderInput,
  DispatchBotProviderResult,
  MeetingBotProvider,
  ParsedBotWebhookEvent,
} from './meeting-bot-provider.interface.js';

export type ProviderFetchFn = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

interface RecallWebhookRawPayload {
  event?: string;
  data?: {
    bot_id?: string;
    bot?: { id?: string; video_url?: string };
    status?: { code?: string };
    data?: { code?: string };
    video_url?: string;
    recording?: {
      media_shortcuts?: {
        video_mixed?: { data?: { download_url?: string } };
      };
    };
  };
}

function mapRecallStatusCode(rawCode: string): BotStatus | null {
  const code = rawCode.toLowerCase();
  if (code.includes('joining') || code.includes('waiting_room')) {
    return BotStatus.JOINING;
  }
  if (code.includes('in_call') || code.includes('recording_start')) {
    return BotStatus.IN_CALL;
  }
  if (code.includes('call_ended') || code.includes('processing')) {
    return BotStatus.PROCESSING_RECORDING;
  }
  if (code === 'done' || code.includes('recording_done')) {
    return BotStatus.COMPLETED;
  }
  if (code.includes('fatal') || code.includes('error') || code.includes('failed')) {
    return BotStatus.FAILED;
  }
  return null;
}

@Injectable()
export class RecallBotProvider implements MeetingBotProvider {
  readonly providerName = 'RECALL_AI';
  private readonly apiKey: string;
  private readonly region: string;
  private readonly webhookSecret: string;
  private readonly fetchFn: ProviderFetchFn;

  constructor(
    @Optional() config?: ConfigService,
    @Optional()
    options?: {
      apiKey?: string;
      region?: string;
      webhookSecret?: string;
      fetchFn?: ProviderFetchFn;
    },
  ) {
    this.apiKey = (
      options?.apiKey ??
      config?.get<string>('RECALL_API_KEY') ??
      process.env.RECALL_API_KEY ??
      ''
    ).trim();
    this.region = (
      options?.region ??
      config?.get<string>('RECALL_REGION') ??
      process.env.RECALL_REGION ??
      'us-west-2'
    ).trim();
    this.webhookSecret = (
      options?.webhookSecret ??
      config?.get<string>('RECALL_WEBHOOK_SECRET') ??
      process.env.RECALL_WEBHOOK_SECRET ??
      ''
    ).trim();
    this.fetchFn = options?.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  async dispatchBot(
    input: DispatchBotProviderInput,
  ): Promise<DispatchBotProviderResult> {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException(
        'O bot automático (Recall.ai) ainda não está configurado neste ambiente (RECALL_API_KEY ausente). Configure a chave no Render ou use Captura por Áudio / Upload Manual.',
      );
    }

    const endpoint = `https://${this.region}.recall.ai/api/v1/bot/`;
    const response = await this.fetchFn(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Token ${this.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        meeting_url: input.meetingUrl,
        bot_name: input.botName,
        ...(input.joinAt ? { join_at: input.joinAt } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new InternalServerErrorException(
        `Recall.ai rejeitou o despacho do bot (HTTP ${response.status}): ${errText.slice(0, 200)}`,
      );
    }

    const data = (await response.json()) as { id?: string };
    if (!data.id) {
      throw new InternalServerErrorException(
        'Recall.ai não retornou o identificador do bot.',
      );
    }

    return { externalBotId: data.id, raw: data };
  }

  verifyWebhookSignature(
    _rawBody: string | undefined,
    headers: Record<string, string | string[] | undefined>,
  ): boolean {
    if (!this.webhookSecret) return false;
    const rawHeader =
      headers['x-recall-webhook-secret'] ??
      headers['x-webhook-secret'] ??
      headers['authorization'];
    const provided = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (!provided) return false;

    const cleaned = provided.replace(/^Bearer\s+/i, '').trim();
    const expectedBuf = Buffer.from(this.webhookSecret, 'utf8');
    const providedBuf = Buffer.from(cleaned, 'utf8');
    if (expectedBuf.length !== providedBuf.length) return false;
    return timingSafeEqual(expectedBuf, providedBuf);
  }

  parseWebhookEvent(payload: unknown): ParsedBotWebhookEvent | null {
    if (!payload || typeof payload !== 'object') return null;
    const p = payload as RecallWebhookRawPayload;
    const externalBotId = p.data?.bot_id ?? p.data?.bot?.id;
    if (!externalBotId) return null;

    const rawEvent =
      p.data?.status?.code ?? p.data?.data?.code ?? p.event ?? '';
    const botStatus = mapRecallStatusCode(rawEvent);
    const recordingUrl =
      p.data?.video_url ??
      p.data?.bot?.video_url ??
      p.data?.recording?.media_shortcuts?.video_mixed?.data?.download_url ??
      null;
    const isFinalDone =
      botStatus === BotStatus.COMPLETED || rawEvent.toLowerCase() === 'done';

    return {
      externalBotId,
      botStatus,
      recordingUrl,
      isFinalDone,
      rawEvent,
    };
  }
}
