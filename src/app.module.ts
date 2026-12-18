import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AuthModule } from './auth/auth.module.js';
import { BillingModule } from './billing/billing.module.js';
import { CasesModule } from './cases/cases.module.js';
import { MeetingsModule } from './meetings/meetings.module.js';
import { OrganizationsModule } from './organizations/organizations.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { SemanticMemoryModule } from './semantic-memory/semantic-memory.module.js';

/**
 * Superfície ativa da Oitiva (Auditoria e Produção de Prova Oral).
 * Módulos legados de vendas (CrmModule, RoleplayModule, CoachingModule,
 * PlaybooksModule, ActionsModule, CaptureModule, BriefingsModule,
 * IntegrationsModule) foram desregistrados para eliminar superfície HTTP morta.
 */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ThrottlerModule.forRoot([{ ttl: 60000, limit: 30 }]),
    PrismaModule,
    SemanticMemoryModule,
    AuthModule,
    BillingModule,
    OrganizationsModule,
    CasesModule,
    MeetingsModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
