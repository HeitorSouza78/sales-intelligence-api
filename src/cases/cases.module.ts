import { Module } from '@nestjs/common';
import { BriefingsModule } from '../briefings/briefings.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { CaseAccessService } from './case-access.service.js';
import { CaseDocumentsService } from './case-documents.service.js';
import { CasePdfParserService } from './case-pdf-parser.service.js';
import { CasesController } from './cases.controller.js';
import { CasesService } from './cases.service.js';
import { MediaRetentionWorker } from './media-retention.worker.js';

@Module({
  imports: [PrismaModule, BriefingsModule],
  controllers: [CasesController],
  providers: [
    CaseAccessService,
    CasePdfParserService,
    CaseDocumentsService,
    CasesService,
    MediaRetentionWorker,
  ],
  exports: [
    CaseAccessService,
    CasePdfParserService,
    CaseDocumentsService,
    CasesService,
    MediaRetentionWorker,
  ],
})
export class CasesModule {}
