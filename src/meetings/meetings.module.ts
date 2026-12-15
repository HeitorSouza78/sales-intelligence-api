import { Module } from '@nestjs/common';
import { ActionsModule } from '../actions/actions.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { BriefingsModule } from '../briefings/briefings.module.js';
import { IntegrationsModule } from '../integrations/integrations.module.js';
import { MeetingsController } from './meetings.controller.js';
import { MeetingsGateway } from './meetings.gateway.js';
import { MeetingsService } from './meetings.service.js';
import { WebhookSecretGuard } from './webhook-secret.guard.js';

@Module({
  imports: [AuthModule, IntegrationsModule, ActionsModule, BriefingsModule], // AuthModule p/ WS/DemoSeeder; IntegrationsModule p/ Outbound Webhooks; ActionsModule p/ Fila Pós-Call; BriefingsModule p/ pgvector & Contas
  controllers: [MeetingsController],
  providers: [MeetingsService, MeetingsGateway, WebhookSecretGuard],
  exports: [MeetingsGateway],
})
export class MeetingsModule { }
