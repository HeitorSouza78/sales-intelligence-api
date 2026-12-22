import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { CourtCode, LegalArea, UserRole } from '@prisma/client';
import type { Request, Response } from 'express';
import {
  type AuthenticatedUser,
  JwtAuthGuard,
} from '../auth/jwt-auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { RolesGuard } from '../auth/roles.guard.js';
import { CaseAnalysisService } from './case-analysis.service.js';
import { CaseDocumentsService } from './case-documents.service.js';
import { CaseExportService } from './case-export.service.js';
import { CasesService } from './cases.service.js';
import {
  ReviewCaseFindingDto,
  RunCaseAnalysisDto,
} from './dto/case-analysis.dto.js';
import { ExportCaseDocxDto } from './dto/case-export.dto.js';
import {
  AddCaseMemberDto,
  CreateLegalCaseDto,
  RequestDocumentUploadDto,
  UpdateLegalCaseDto,
} from './dto/cases.dto.js';
import { LegalDemoSeederService } from './legal-demo-seeder.service.js';

type AuthedReq = Request & { user: AuthenticatedUser };

@Controller('cases')
@UseGuards(JwtAuthGuard)
export class CasesController {
  constructor(
    private readonly casesService: CasesService,
    private readonly documentsService: CaseDocumentsService,
    private readonly analysisService: CaseAnalysisService,
    private readonly exportService: CaseExportService,
    private readonly demoSeeder: LegalDemoSeederService,
  ) {}

  @Get('theses')
  listTheses(@Query('area') area?: LegalArea) {
    return this.analysisService.listTheses(area || undefined);
  }

  @Post('seed-demo')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles(UserRole.MANAGER)
  seedDemoCase(@Req() req: AuthedReq) {
    return this.demoSeeder.seedDemoCaseForOrganization({
      organizationId: req.user.organizationId,
      userId: req.user.id,
    });
  }

  @Get()
  listCases(
    @Req() req: AuthedReq,
    @Query('area') area?: LegalArea,
    @Query('court') court?: CourtCode,
    @Query('isSecretJustice') isSecretRaw?: string,
    @Query('q') q?: string,
  ) {
    const isSecretJustice =
      isSecretRaw === 'true'
        ? true
        : isSecretRaw === 'false'
          ? false
          : undefined;
    return this.casesService.listCases(req.user, {
      area: area || undefined,
      court: court || undefined,
      isSecretJustice,
      q,
    });
  }

  @Post()
  createCase(@Req() req: AuthedReq, @Body() dto: CreateLegalCaseDto) {
    return this.casesService.createCase(req.user, dto, req);
  }

  @Get(':id')
  getCaseById(
    @Req() req: AuthedReq,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.casesService.getCaseById(req.user, id, req);
  }

  @Patch(':id')
  updateCase(
    @Req() req: AuthedReq,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateLegalCaseDto,
  ) {
    return this.casesService.updateCase(req.user, id, dto, req);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  deleteCase(
    @Req() req: AuthedReq,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.casesService.deleteCase(req.user, id, req);
  }

  @Post(':id/members')
  addMember(
    @Req() req: AuthedReq,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddCaseMemberDto,
  ) {
    return this.casesService.addMember(req.user, id, dto, req);
  }

  @Delete(':id/members/:memberUserId')
  @HttpCode(HttpStatus.OK)
  removeMember(
    @Req() req: AuthedReq,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('memberUserId', ParseUUIDPipe) memberUserId: string,
  ) {
    return this.casesService.removeMember(req.user, id, memberUserId, req);
  }

  @Get(':id/audit-logs')
  listAuditLogs(
    @Req() req: AuthedReq,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('limit') limitRaw?: string,
  ) {
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
    return this.casesService.listAuditLogs(
      req.user,
      id,
      Number.isFinite(limit) ? limit : 50,
    );
  }

  // ─── Peças Processuais (PDFs) ───────────────────────────────────────────

  @Post(':id/documents/upload-url')
  requestDocumentUploadUrl(
    @Req() req: AuthedReq,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RequestDocumentUploadDto,
  ) {
    return this.documentsService.requestUploadUrl(req.user, id, dto);
  }

  @Post(':id/documents/:docId/confirm')
  @HttpCode(HttpStatus.OK)
  confirmDocumentUpload(
    @Req() req: AuthedReq,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('docId', ParseUUIDPipe) docId: string,
  ) {
    return this.documentsService.confirmUpload(req.user, id, docId, req);
  }

  @Get(':id/documents/:docId/download-url')
  getDocumentDownloadUrl(
    @Req() req: AuthedReq,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('docId', ParseUUIDPipe) docId: string,
  ) {
    return this.documentsService.getDownloadUrl(req.user, id, docId, req);
  }

  @Delete(':id/documents/:docId')
  @HttpCode(HttpStatus.OK)
  deleteDocument(
    @Req() req: AuthedReq,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('docId', ParseUUIDPipe) docId: string,
  ) {
    return this.documentsService.deleteDocument(req.user, id, docId, req);
  }

  @Get(':id/analyses')
  listAnalyses(
    @Req() req: AuthedReq,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.analysisService.listAnalyses(req.user, id);
  }

  @Get(':id/analyses/latest')
  getLatestAnalysis(
    @Req() req: AuthedReq,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.analysisService.getLatestAnalysis(req.user, id);
  }

  @Post(':id/analyses')
  @HttpCode(HttpStatus.ACCEPTED)
  runAnalysis(
    @Req() req: AuthedReq,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RunCaseAnalysisDto,
  ) {
    return this.analysisService.runAnalysis(req.user, id, dto, req);
  }

  @Patch(':id/analyses/:analysisId/findings/:findingId/review')
  reviewFinding(
    @Req() req: AuthedReq,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('analysisId', ParseUUIDPipe) analysisId: string,
    @Param('findingId') findingId: string,
    @Body() dto: ReviewCaseFindingDto,
  ) {
    return this.analysisService.reviewFinding(
      req.user,
      id,
      analysisId,
      findingId,
      dto,
      req,
    );
  }

  @Post(':id/export-docx')
  @HttpCode(HttpStatus.OK)
  async exportCaseDocx(
    @Req() req: AuthedReq,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ExportCaseDocxDto,
    @Res() res: Response,
  ) {
    const { buffer, fileName } = await this.exportService.exportCaseDocx(
      req.user,
      id,
      dto,
      req,
    );
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${fileName}"`,
    );
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    res.send(buffer);
  }
}
