import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PrismaModule } from '../prisma/prisma.module.js';
import { CrmController } from './crm.controller.js';
import { CrmService } from './crm.service.js';
import { CrmTokenManager } from './crm-token.manager.js';

@Module({
  imports: [PrismaModule, JwtModule.register({})],
  controllers: [CrmController],
  providers: [CrmTokenManager, CrmService],
  exports: [CrmService, CrmTokenManager],
})
export class CrmModule {}
