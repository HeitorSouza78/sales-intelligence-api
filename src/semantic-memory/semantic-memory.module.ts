import { Module } from '@nestjs/common';
import { SemanticMemoryService } from '../briefings/semantic-memory.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';

/**
 * Módulo isolado de memória semântica (pgvector + Amazon Bedrock Titan Embed v2)
 * utilizado pelo domínio jurídico (CasesModule / MeetingsModule) sem expor
 * rotas HTTP comerciais legadas (/accounts/* ou /briefings/*).
 */
@Module({
  imports: [PrismaModule],
  providers: [SemanticMemoryService],
  exports: [SemanticMemoryService],
})
export class SemanticMemoryModule {}
