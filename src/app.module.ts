import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { ActionsModule } from './actions/actions.module.js';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AuthModule } from './auth/auth.module.js';
import { BillingModule } from './billing/billing.module.js';
import { BriefingsModule } from './briefings/briefings.module.js';
import { CaptureModule } from './capture/capture.module.js';
import { CasesModule } from './cases/cases.module.js';
import { CoachingModule } from './coaching/coaching.module.js';
import { CrmModule } from './crm/crm.module.js';
import { IntegrationsModule } from './integrations/integrations.module.js';
import { MeetingsModule } from './meetings/meetings.module.js';
import { OrganizationsModule } from './organizations/organizations.module.js';
import { PlaybooksModule } from './playbooks/playbooks.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { RoleplayModule } from './roleplay/roleplay.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ThrottlerModule.forRoot([{ ttl: 60000, limit: 30 }]),
    PrismaModule,
    AuthModule,
    BillingModule,
    OrganizationsModule,
    IntegrationsModule,
    PlaybooksModule,
    CoachingModule,
    MeetingsModule,
    CaptureModule,
    RoleplayModule,
    CrmModule,
    ActionsModule,
    BriefingsModule,
    CasesModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
