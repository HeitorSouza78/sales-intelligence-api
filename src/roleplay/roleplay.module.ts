import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RoleplayController } from './roleplay.controller.js';
import { RoleplayService } from './roleplay.service.js';

@Module({
  imports: [PrismaModule, AuthModule],
  controllers: [RoleplayController],
  providers: [RoleplayService],
  exports: [RoleplayService],
})
export class RoleplayModule {}
