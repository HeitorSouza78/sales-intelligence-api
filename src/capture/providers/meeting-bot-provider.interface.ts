import { BotStatus } from '@prisma/client';

export interface DispatchBotProviderInput {
  meetingUrl: string;
  botName: string;
  joinAt?: string;
  metadata?: Record<string, string>;
}

export interface DispatchBotProviderResult {
  externalBotId: string;
  raw?: unknown;
}

export interface ParsedBotWebhookEvent {
  externalBotId: string;
  botStatus: BotStatus | null;
  recordingUrl: string | null;
  isFinalDone: boolean;
  rawEvent: string;
}

export interface MeetingBotProvider {
  readonly providerName: string;

  isConfigured(): boolean;

  dispatchBot(
    input: DispatchBotProviderInput,
  ): Promise<DispatchBotProviderResult>;

  verifyWebhookSignature(
    rawBody: string | undefined,
    headers: Record<string, string | string[] | undefined>,
  ): boolean;

  parseWebhookEvent(payload: unknown): ParsedBotWebhookEvent | null;
}
