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
import { AccountsService } from './accounts.service.js';
import { CreateProspectAccountDto } from './dto/briefings.dto.js';

@Controller('accounts')
@UseGuards(JwtAuthGuard)
export class AccountsController {
  constructor(private readonly accountsService: AccountsService) {}

  @Get()
  list(
    @Req() req: AuthenticatedRequest,
    @Query('q') q?: string,
  ) {
    return this.accountsService.listAccounts(req.user, q);
  }

  @Post()
  create(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateProspectAccountDto,
  ) {
    return this.accountsService.createAccount(req.user, dto);
  }

  @Get(':id')
  getDossier(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.accountsService.getAccountDossier(req.user, id);
  }
}
