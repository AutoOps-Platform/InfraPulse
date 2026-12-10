import type { Server } from 'node:http';
import {
  Catch,
  HttpException,
  ValidationPipe,
  type ArgumentsHost,
  type ExceptionFilter,
  type INestApplication,
} from '@nestjs/common';
import {
  ApiProperty,
  DocumentBuilder,
  SwaggerModule,
  getSchemaPath,
} from '@nestjs/swagger';
import type { Response } from 'express';
import type { ManagementConfig } from '../../config/app.config.js';
import { AiopsIncidentDto } from '../modules/aiops-incidents/dto/aiops-incidents.dto.js';
import { AuditDto } from '../modules/audit/dto/audit.dto.js';
import { GroupDto } from '../modules/groups/dto/groups.dto.js';
import { ServerDto } from '../modules/servers/dto/servers.dto.js';
import { SslTargetDto } from '../modules/ssl-targets/dto/ssl-targets.dto.js';
import { ApiError, systemClock, type ApiCode, type Clock } from './errors.js';
import {
  createRateLimitMiddleware,
  createStrictJsonBodyMiddleware,
  sendError,
  type BoundaryRequest,
} from './http-middleware.js';
import { parseStrictJson } from './pagination.js';

export { parseStrictJson };

const MAX_JSON_BODY_BYTES = 128 * 1024;

const HTTP_STATUS_TO_CODE: Record<number, ApiCode> = {
  400: 'invalid_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  413: 'payload_too_large',
  429: 'rate_limited',
  503: 'dependency_unavailable',
};

export function inventoryPageSchema(model: string) {
  return {
    type: 'object' as const,
    required: ['items', 'next_cursor'],
    properties: {
      items: { type: 'array' as const, items: { $ref: getSchemaPath(model) } },
      next_cursor: {
        type: 'string' as const,
        nullable: true,
        description: 'Opaque validated continuation cursor; null at end.',
      },
    },
  };
}

export class ApiErrorDto {
  @ApiProperty({ description: 'Finite sanitized error code.' })
  code!: string;

  @ApiProperty({ description: 'Finite public message; no exception detail.' })
  message!: string;

  @ApiProperty({ format: 'uuid' })
  request_id!: string;
}

export class MeDto {
  @ApiProperty({ enum: ['user'] })
  kind!: 'user';

  @ApiProperty()
  issuer!: string;

  @ApiProperty({ description: 'Stable opaque subject, never inferred from a username.' })
  subject!: string;

  @ApiProperty()
  context!: string;

  @ApiProperty({ enum: ['Viewer', 'Operator', 'Admin'] })
  role!: string;

  @ApiProperty({ required: false, maxLength: 128 })
  display?: string;
}

@Catch()
class SanitizedExceptionFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const normalized =
      error instanceof ApiError
        ? error
        : error instanceof HttpException
          ? new ApiError(HTTP_STATUS_TO_CODE[error.getStatus()] ?? 'internal_error')
          : new ApiError('internal_error');
    sendError(http.getRequest<BoundaryRequest>(), http.getResponse<Response>(), normalized);
  }
}

export function installHttpBoundary(
  app: INestApplication,
  config: ManagementConfig,
  clock: Clock = systemClock,
): void {
  const server = app.getHttpServer() as Server & { maxHeaderSize: number };
  server.maxHeaderSize = 16 * 1024;
  server.maxHeadersCount = 64;
  server.headersTimeout = 5000;
  server.requestTimeout = 70_000;
  server.keepAliveTimeout = 5000;
  server.setTimeout(70_000);

  const express = app.getHttpAdapter().getInstance() as {
    disable: (name: string) => void;
    set: (name: string, value: string | boolean) => void;
  };
  express.disable('x-powered-by');
  express.set('query parser', 'simple');
  express.set('trust proxy', false);

  app.use(createRateLimitMiddleware(config, clock));
  app.use(createStrictJsonBodyMiddleware(MAX_JSON_BODY_BYTES));
  app.useGlobalFilters(new SanitizedExceptionFilter());
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      transformOptions: { enableImplicitConversion: false },
      whitelist: true,
      forbidNonWhitelisted: true,
      forbidUnknownValues: true,
      validationError: { target: false, value: false },
      exceptionFactory: () => new ApiError('invalid_request'),
    }),
  );
}

export function managementOpenApi(app: INestApplication) {
  const config = new DocumentBuilder()
    .setTitle('InfraPulse Management')
    .setVersion('1')
    .setDescription(
      'Default deny. Per-request signed method, exact raw target and body; nonce is single use. User Viewer/Operator read only; Admin mutations. AWS onboarding uses native SSM and Amazon Managed Prometheus (AMP). Signed HTTP does not replace TLS.',
    )
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'Ed25519 JWT',
        description: 'User assertion, maximum 60 seconds; org role and default context required.',
      },
      'AdminAssertion',
    )
    .build();

  return SwaggerModule.createDocument(app, config, {
    extraModels: [ApiErrorDto, MeDto, ServerDto, GroupDto, AuditDto, SslTargetDto, AiopsIncidentDto],
  });
}

export function installOpenApi(
  app: INestApplication,
  options: { enabled: boolean; listenHost: string } = {
    enabled: false,
    listenHost: '127.0.0.1',
  },
): void {
  if (!options.enabled) return;
  if (!['127.0.0.1', '::1'].includes(options.listenHost)) {
    throw new Error('Loopback docs required.');
  }
  app.use(
    '/docs',
    (
      req: { socket: { remoteAddress?: string } },
      res: { status: (code: number) => { end: () => void } },
      next: () => void,
    ) => {
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) {
        res.status(404).end();
        return;
      }
      next();
    },
  );
  SwaggerModule.setup('docs', app, managementOpenApi(app), {
    swaggerOptions: { persistAuthorization: false },
    raw: false,
  });
}
