import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { IntegrationsModule } from '../integrations/integrations.module.js';
import { MeetingsController } from './meetings.controller.js';
import { MeetingsGateway } from './meetings.gateway.js';
import { MeetingsService } from './meetings.service.js';
import { WebhookSecretGuard } from './webhook-secret.guard.js';

@Module({
  imports: [AuthModule, IntegrationsModule], // AuthModule p/ WS handshake; IntegrationsModule p/ Outbound Webhooks
  controllers: [MeetingsController],
  providers: [MeetingsService, MeetingsGateway, WebhookSecretGuard],
  exports: [MeetingsGateway],
})
export class MeetingsModule { }
