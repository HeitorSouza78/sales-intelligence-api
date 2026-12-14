import { Global, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { BillingController } from './billing.controller.js';
import { BillingService } from './billing.service.js';
import { QuotaService } from './quota.service.js';
import { UsageLedgerService } from './usage-ledger.service.js';

@Global()
@Module({
  imports: [PrismaModule, AuthModule],
  controllers: [BillingController],
  providers: [QuotaService, UsageLedgerService, BillingService],
  exports: [QuotaService, UsageLedgerService, BillingService],
})
export class BillingModule {}
