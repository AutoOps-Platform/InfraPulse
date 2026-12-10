import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import {
  AiopsServiceOnly,
  CurrentUser,
  UserOrAiopsRoles,
  UserRoles,
  type UserPrincipal,
} from '../../auth/guards/auth.guard.js';
import {
  AiopsChatRequestDto,
  AiopsIncidentDto,
  AiopsPredictiveScanRequestDto,
  RecordAiopsIncidentDto,
  RecordApprovalDecisionDto,
  ResolveAiopsIncidentDto,
  TestAiopsTelegramDto,
  UpdateAiopsSettingsDto,
} from '../dto/aiops-incidents.dto.js';
import { AiopsIncidentsService } from '../services/aiops-incidents.service.js';
import { AiopsProxyService } from '../services/aiops-proxy.service.js';
import { AiopsSettingsService } from '../services/aiops-settings.service.js';

type AuditRequest = { managementRequestId: string };

@ApiTags('AIOps Incidents')
@ApiBearerAuth('AdminAssertion')
@ApiResponse({ status: 401, description: 'Invalid assertion or internal token' })
@ApiResponse({ status: 403, description: 'Role not allowed' })
@ApiResponse({ status: 503, description: 'Dependency/audit unavailable' })
@Controller('api/v1/aiops')
export class AiopsIncidentsController {
  constructor(
    private readonly incidents: AiopsIncidentsService,
    private readonly proxy: AiopsProxyService,
    private readonly settings: AiopsSettingsService,
  ) {}

  @Get('incidents')
  @UserOrAiopsRoles('Viewer', 'Operator', 'Admin')
  @ApiOkResponse({ description: 'List AIOps incident history and approval status.' })
  @ApiOperation({ summary: 'List AIOps incidents' })
  list(@Query() query: Record<string, unknown>) {
    return this.incidents.list(query);
  }

  @Post('incidents')
  @AiopsServiceOnly()
  @ApiCreatedResponse({ type: AiopsIncidentDto })
  @ApiOperation({ summary: 'Record an AIOps incident analyzed by SaSa AI' })
  record(@Body() input: RecordAiopsIncidentDto) {
    return this.incidents.recordFromAiops(input);
  }

  @Post('incidents/resolve')
  @HttpCode(200)
  @AiopsServiceOnly()
  @ApiOkResponse({ description: 'Marks matching active firing incidents as resolved.' })
  @ApiOperation({ summary: 'Mark active AIOps incidents resolved by fingerprint' })
  resolve(@Body() input: ResolveAiopsIncidentDto) {
    return this.incidents.resolveByFingerprint(input);
  }

  @Patch('incidents/by-approval/:approvalId/decision')
  @HttpCode(200)
  @AiopsServiceOnly()
  @ApiOkResponse({ type: AiopsIncidentDto })
  @ApiOperation({ summary: 'Persist Telegram HITL approval decision by approval_id' })
  decideByApprovalId(
    @Param('approvalId') approvalId: string,
    @Body() input: RecordApprovalDecisionDto,
  ) {
    return this.incidents.decideByApprovalId(approvalId, input);
  }

  @Get('incidents/:id')
  @UserRoles('Viewer', 'Operator', 'Admin')
  @ApiOkResponse({ type: AiopsIncidentDto })
  @ApiOperation({ summary: 'Get AIOps incident detail' })
  get(@Param('id') id: string) {
    return this.incidents.get(id);
  }

  @Post('incidents/:id/decision')
  @HttpCode(200)
  @UserRoles('Admin')
  @ApiOkResponse({ type: AiopsIncidentDto })
  @ApiOperation({ summary: 'Record Admin approval or rejection decision in database' })
  decide(
    @Param('id') id: string,
    @Body() input: RecordApprovalDecisionDto,
    @CurrentUser() actor: UserPrincipal,
    @Req() req: AuditRequest,
  ) {
    return this.incidents.decideById(id, input, actor, req.managementRequestId);
  }

  @Post('chat')
  @HttpCode(200)
  @UserRoles('Viewer', 'Operator', 'Admin')
  @ApiOkResponse({ description: 'Ask SaSa AI Assistant via AIOps server proxy.' })
  @ApiOperation({ summary: 'Chat with SaSa AI Assistant' })
  chat(@Body() input: AiopsChatRequestDto) {
    return this.proxy.chat(input);
  }

  @Post('predictive/scan')
  @HttpCode(200)
  @UserRoles('Viewer', 'Operator', 'Admin')
  @ApiOkResponse({ description: 'Run predictive exhaustion and anomaly scan via AIOps server.' })
  @ApiOperation({ summary: 'Run fleet predictive scan' })
  predictiveScan(@Body() input: AiopsPredictiveScanRequestDto) {
    return this.proxy.predictiveScan(input);
  }

  @Get('runbooks')
  @UserRoles('Viewer', 'Operator', 'Admin')
  @ApiOkResponse({ description: 'List SaSa AI runbook catalog via AIOps server.' })
  @ApiOperation({ summary: 'List AIOps runbook catalog' })
  runbooks() {
    return this.proxy.listRunbooks();
  }

  @Get('settings')
  @UserRoles('Admin')
  @ApiOkResponse({ description: 'Read AIOps & Telegram runtime settings backed by AWS SSM.' })
  @ApiOperation({ summary: 'Get AIOps runtime settings (Admin only)' })
  getSettings() {
    return this.settings.getSettings();
  }

  @Put('settings')
  @HttpCode(200)
  @UserRoles('Admin')
  @ApiOkResponse({ description: 'Persist AIOps & Telegram settings to AWS SSM and hot-reload.' })
  @ApiOperation({ summary: 'Update AIOps runtime settings (Admin only)' })
  updateSettings(
    @Body() input: UpdateAiopsSettingsDto,
    @CurrentUser() actor: UserPrincipal,
    @Req() req: AuditRequest,
  ) {
    return this.settings.updateSettings(input, actor, req.managementRequestId);
  }

  @Post('settings/telegram/test')
  @HttpCode(200)
  @UserRoles('Admin')
  @ApiOkResponse({ description: 'Send a live connectivity test message to configured Telegram chat.' })
  @ApiOperation({ summary: 'Test Telegram Bot notification delivery (Admin only)' })
  testTelegram(@Body() input: TestAiopsTelegramDto) {
    return this.settings.testTelegram(input);
  }
}
