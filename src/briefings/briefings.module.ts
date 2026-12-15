import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { AccountsController } from './accounts.controller.js';
import { AccountsService } from './accounts.service.js';
import { BriefingsController } from './briefings.controller.js';
import { BriefingsService } from './briefings.service.js';
import { PreCallBriefingWorker } from './pre-call-briefing.worker.js';
import { SemanticMemoryService } from './semantic-memory.service.js';

@Module({
  imports: [PrismaModule],
  controllers: [AccountsController, BriefingsController],
  providers: [
    AccountsService,
    SemanticMemoryService,
    BriefingsService,
    PreCallBriefingWorker,
  ],
  exports: [AccountsService, SemanticMemoryService, BriefingsService],
})
export class BriefingsModule {}
