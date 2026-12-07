import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { CoachingController } from './coaching.controller.js';
import { CoachingService } from './coaching.service.js';

@Module({
  imports: [AuthModule],
  controllers: [CoachingController],
  providers: [CoachingService],
})
export class CoachingModule {}
