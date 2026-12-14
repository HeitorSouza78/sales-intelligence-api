import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AuthModule } from './auth/auth.module.js';
import { BillingModule } from './billing/billing.module.js';
import { CaptureModule } from './capture/capture.module.js';
import { CoachingModule } from './coaching/coaching.module.js';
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
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
