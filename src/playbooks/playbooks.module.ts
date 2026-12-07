import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { WebhookSecretGuard } from '../meetings/webhook-secret.guard.js';
import { PlaybooksController } from './playbooks.controller.js';
import { PlaybooksService } from './playbooks.service.js';

@Module({
  imports: [AuthModule],
  controllers: [PlaybooksController],
  providers: [PlaybooksService, WebhookSecretGuard],
  exports: [PlaybooksService],
})
export class PlaybooksModule {}
