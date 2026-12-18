import { Module } from '@nestjs/common';
import { ActionsModule } from '../actions/actions.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { BriefingsModule } from '../briefings/briefings.module.js';
import { CasesModule } from '../cases/cases.module.js';
import { IntegrationsModule } from '../integrations/integrations.module.js';
import { MeetingsController } from './meetings.controller.js';
import { MeetingsGateway } from './meetings.gateway.js';
import { MeetingsService } from './meetings.service.js';
import { WebhookSecretGuard } from './webhook-secret.guard.js';

@Module({
  imports: [AuthModule, IntegrationsModule, ActionsModule, BriefingsModule, CasesModule],
  controllers: [MeetingsController],
  providers: [MeetingsService, MeetingsGateway, WebhookSecretGuard],
  exports: [MeetingsGateway],
})
export class MeetingsModule { }
