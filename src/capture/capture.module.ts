import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { MeetingsModule } from '../meetings/meetings.module.js';
import { CaptureController } from './capture.controller.js';
import { CaptureIngressService } from './capture-ingress.service.js';
import { CaptureService } from './capture.service.js';
import { RecallBotProvider } from './providers/recall-bot.provider.js';

@Module({
  imports: [AuthModule, MeetingsModule],
  controllers: [CaptureController],
  providers: [RecallBotProvider, CaptureIngressService, CaptureService],
  exports: [CaptureService, CaptureIngressService, RecallBotProvider],
})
export class CaptureModule {}
