import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import {
  CurrentUser,
  UserOrAiopsRoles,
  UserRoles,
  type UserPrincipal,
} from '../../auth/guards/auth.guard.js';
import { CreateLoadTestRunDto, LoadTestRunDto } from '../dto/load-tests.dto.js';
import { LoadTestsService } from '../services/load-tests.service.js';

type AuditRequest = { managementRequestId: string };

@ApiTags('Load Tests')
@ApiBearerAuth('AdminAssertion')
@ApiResponse({ status: 401, description: 'Invalid assertion or internal token' })
@ApiResponse({ status: 403, description: 'Role not allowed' })
@ApiResponse({ status: 503, description: 'Load tester Lambda or DB unavailable' })
@Controller('api/v1/load-tests/runs')
export class LoadTestsController {
  constructor(private readonly service: LoadTestsService) {}

  @Get()
  @UserOrAiopsRoles('Viewer', 'Operator', 'Admin')
  @ApiOkResponse({ description: 'List cloud load test runs and live reconciled summaries.' })
  @ApiOperation({ summary: 'List load test runs' })
  list(@Query() query: Record<string, unknown>) {
    return this.service.list(query);
  }

  @Get(':id')
  @UserOrAiopsRoles('Viewer', 'Operator', 'Admin')
  @ApiOkResponse({ type: LoadTestRunDto })
  @ApiOperation({ summary: 'Get load test run detail and reconcile worker results from S3' })
  get(@Param('id') id: string) {
    return this.service.get(id);
  }

  @Post()
  @UserRoles('Admin')
  @ApiCreatedResponse({ type: LoadTestRunDto })
  @ApiOperation({ summary: 'Start a distributed k6 or Locust load test on AWS Container Lambda' })
  create(
    @Body() input: CreateLoadTestRunDto,
    @CurrentUser() actor: UserPrincipal,
    @Req() req: AuditRequest,
  ) {
    return this.service.createRun(input, actor, req.managementRequestId);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @UserRoles('Admin')
  @ApiOkResponse({ type: LoadTestRunDto })
  @ApiOperation({ summary: 'Request early cancellation via S3 cancel marker' })
  cancel(
    @Param('id') id: string,
    @CurrentUser() actor: UserPrincipal,
    @Req() req: AuditRequest,
  ) {
    return this.service.cancelRun(id, actor, req.managementRequestId);
  }

  @Delete(':id')
  @HttpCode(204)
  @UserRoles('Admin')
  @ApiNoContentResponse({ description: 'Deleted finished load test run record.' })
  @ApiOperation({ summary: 'Delete a finished load test run' })
  remove(
    @Param('id') id: string,
    @CurrentUser() actor: UserPrincipal,
    @Req() req: AuditRequest,
  ) {
    return this.service.deleteRun(id, actor, req.managementRequestId);
  }
}
