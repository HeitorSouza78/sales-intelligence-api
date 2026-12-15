import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  type AuthenticatedRequest,
  JwtAuthGuard,
} from '../auth/jwt-auth.guard.js';
import { BriefingsService } from './briefings.service.js';
import { GenerateBriefingDto } from './dto/briefings.dto.js';

@Controller('briefings')
@UseGuards(JwtAuthGuard)
export class BriefingsController {
  constructor(private readonly briefingsService: BriefingsService) {}

  @Get()
  list(
    @Req() req: AuthenticatedRequest,
    @Query('prospectAccountId') prospectAccountId?: string,
  ) {
    return this.briefingsService.listBriefings(
      req.user,
      prospectAccountId || undefined,
    );
  }

  @Get(':id')
  findOne(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.briefingsService.getBriefingById(req.user, id);
  }

  @Post('generate')
  generate(
    @Req() req: AuthenticatedRequest,
    @Body() dto: GenerateBriefingDto,
  ) {
    return this.briefingsService.generateBriefing(req.user, dto);
  }
}
