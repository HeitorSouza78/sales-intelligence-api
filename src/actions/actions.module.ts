import { Module } from '@nestjs/common';
import { CrmModule } from '../crm/crm.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { ActionExecutionWorker } from './action-execution.worker.js';
import { ActionsController } from './actions.controller.js';
import { ActionsService } from './actions.service.js';

@Module({
  imports: [PrismaModule, CrmModule],
  controllers: [ActionsController],
  providers: [ActionExecutionWorker, ActionsService],
  exports: [ActionsService, ActionExecutionWorker],
})
export class ActionsModule {}
