import { forwardRef, Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module.js';
import { MeetingsModule } from '../meetings/meetings.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { SemanticMemoryModule } from '../semantic-memory/semantic-memory.module.js';
import { CaseAccessService } from './case-access.service.js';
import { CaseAnalysisService } from './case-analysis.service.js';
import { CaseDocumentsService } from './case-documents.service.js';
import { CaseExportService } from './case-export.service.js';
import { CasePdfParserService } from './case-pdf-parser.service.js';
import { CasesController } from './cases.controller.js';
import { CasesService } from './cases.service.js';
import { LegalDemoSeederService } from './legal-demo-seeder.service.js';
import { MediaRetentionWorker } from './media-retention.worker.js';

@Module({
  imports: [
    PrismaModule,
    SemanticMemoryModule,
    BillingModule,
    forwardRef(() => MeetingsModule),
  ],
  controllers: [CasesController],
  providers: [
    CaseAccessService,
    CasePdfParserService,
    CaseDocumentsService,
    CaseAnalysisService,
    CaseExportService,
    LegalDemoSeederService,
    CasesService,
    MediaRetentionWorker,
  ],
  exports: [
    CaseAccessService,
    CasePdfParserService,
    CaseDocumentsService,
    CaseAnalysisService,
    CaseExportService,
    LegalDemoSeederService,
    CasesService,
    MediaRetentionWorker,
  ],
})
export class CasesModule {}
