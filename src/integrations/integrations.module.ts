import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { WebhookOutboxWorker } from './webhook-outbox.worker.js';
import { WebhooksController } from './webhooks.controller.js';
import { WebhooksService } from './webhooks.service.js';

@Module({
  imports: [AuthModule],
  controllers: [WebhooksController],
  providers: [WebhooksService, WebhookOutboxWorker],
  exports: [WebhooksService, WebhookOutboxWorker],
})
export class IntegrationsModule {}
