import { ServiceUnavailableException } from '@nestjs/common';
import { BotStatus } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { RecallBotProvider } from './recall-bot.provider.js';

describe('RecallBotProvider (Fase 16A — MeetingBotProvider)', () => {
  it('reporta isConfigured corretamente e retorna 503 se RECALL_API_KEY ausente', async () => {
    const unconfigured = new RecallBotProvider(undefined, {
      apiKey: '',
      webhookSecret: '',
    });
    expect(unconfigured.isConfigured()).toBe(false);
    await expect(
      unconfigured.dispatchBot({
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        botName: 'Notetaker',
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('despacha bot via Recall.ai, valida assinatura webhook com timingSafeEqual e parseia eventos', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 'bot-recall-99' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const provider = new RecallBotProvider(undefined, {
      apiKey: 'rk_live_123',
      region: 'us-west-2',
      webhookSecret: 'super-secret-recall',
      fetchFn: fetchMock,
    });

    expect(provider.isConfigured()).toBe(true);
    const dispatched = await provider.dispatchBot({
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
      botName: 'Sales Intelligence Notetaker',
    });
    expect(dispatched.externalBotId).toBe('bot-recall-99');

    expect(
      provider.verifyWebhookSignature(undefined, {
        'x-recall-webhook-secret': 'super-secret-recall',
      }),
    ).toBe(true);
    expect(
      provider.verifyWebhookSignature(undefined, {
        'x-recall-webhook-secret': 'wrong-secret',
      }),
    ).toBe(false);

    const parsed = provider.parseWebhookEvent({
      event: 'bot.status_change',
      data: {
        bot_id: 'bot-recall-99',
        status: { code: 'done' },
        video_url: 'https://cdn.recall.ai/video.mp4',
      },
    });
    expect(parsed).toMatchObject({
      externalBotId: 'bot-recall-99',
      botStatus: BotStatus.COMPLETED,
      recordingUrl: 'https://cdn.recall.ai/video.mp4',
      isFinalDone: true,
    });
  });
});
