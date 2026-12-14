import { Global, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { BillingController } from './billing.controller.js';
import { BillingService } from './billing.service.js';
import { QuotaService } from './quota.service.js';

@Global()
@Module({
  imports: [PrismaModule, AuthModule],
  controllers: [BillingController],
  providers: [QuotaService, BillingService],
  exports: [QuotaService, BillingService],
})
export class BillingModule {}
