import 'reflect-metadata';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app/app.module.js';
import { SafeLogger } from './app/common/errors.js';
import { installHttpBoundary, installOpenApi } from './app/common/http.js';
import { AiopsRemediationService } from './app/modules/aiops-incidents/services/aiops-remediation.service.js';
import { MetricVerifier } from './app/modules/onboarding/services/metric-verifier.service.js';
import { ServersService } from './app/modules/servers/services/servers.service.js';
import { SslTargetsService } from './app/modules/ssl-targets/services/ssl-targets.service.js';
import { loadConfig, validateAwsConfig, type ManagementConfig } from './config/app.config.js';
import { AwsModule } from './integrations/aws/aws.module.js';
import {
  createQualifiedRuntime,
  type QualifiedRuntime,
} from './integrations/aws/qualified-runtime.js';

export async function createManagementApp(
  config: ManagementConfig,
  qualified?: QualifiedRuntime,
): Promise<INestApplication> {
  if (config.aws && (!qualified || JSON.stringify(config.aws) !== JSON.stringify(qualified.config))) {
    throw new Error('Protected AWS runtime required.');
  }
  if (!config.aws && qualified) {
    throw new Error('Protected AWS runtime mismatch.');
  }

  const onboarding = qualified
    ? {
        awsModule: AwsModule.fromQualifiedPort(qualified.aws),
        accountId: qualified.config.accountId,
        region: qualified.config.region,
        verifier: new MetricVerifier(qualified.aws, qualified.manifest),
        bootstrapAssets: qualified.assets,
        bootstrapUrlTtlSeconds: qualified.config.bootstrapUrlTtlSeconds,
        command: qualified.command,
        presetMatches: qualified.presetMatches,
      }
    : undefined;

  const app = await NestFactory.create(
    AppModule.register(config, onboarding, qualified?.ampRemoteWrite),
    { bodyParser: false, logger: false, abortOnError: false },
  );

  const remediation = app.get(AiopsRemediationService);
  remediation.setSslTargets(app.get(SslTargetsService));
  if (qualified) {
    const servers = app.get(ServersService);
    servers.setBootstrapAssets(qualified.assets);
    servers.setAwsPort(qualified.aws);
    remediation.setAwsPort(qualified.aws);
  }
  installHttpBoundary(app, config);
  installOpenApi(app);
  return app;
}

export async function main(): Promise<void> {
  const logger = new SafeLogger();
  let app: INestApplication | undefined;
  try {
    validateAwsConfig(process.env);
    const config = loadConfig(process.env);
    const qualified = await createQualifiedRuntime(process.env);
    app = await createManagementApp(config, qualified);

    await app.listen(config.PORT);
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      void app?.close().catch(() => {
        process.exitCode = 1;
      });
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    logger.event('startup_ready');
  } catch (error) {
    await app?.close().catch(() => undefined);
    const reason = error instanceof Error ? error.message : 'startup_failed';
    process.stderr.write(`management_startup_failed: ${reason}\n`);
    logger.event('startup_failed', { code: 'internal_error' });
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
