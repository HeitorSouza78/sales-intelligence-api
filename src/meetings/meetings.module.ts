import { forwardRef, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { CasesModule } from '../cases/cases.module.js';
import { SemanticMemoryModule } from '../semantic-memory/semantic-memory.module.js';
import { MeetingsController } from './meetings.controller.js';
import { MeetingsGateway } from './meetings.gateway.js';
import { MeetingsService } from './meetings.service.js';
import { WebhookSecretGuard } from './webhook-secret.guard.js';

@Module({
  imports: [AuthModule, SemanticMemoryModule, forwardRef(() => CasesModule)],
  controllers: [MeetingsController],
  providers: [MeetingsService, MeetingsGateway, WebhookSecretGuard],
  exports: [MeetingsGateway],
})
export class MeetingsModule {}
