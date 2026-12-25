import { randomUUID } from 'node:crypto';
import { fromHttp } from '@aws-sdk/credential-provider-http';
import type { PresetMatcher } from '../../app/modules/onboarding/repositories/onboarding.repository.js';
import {
  createCanonicalBootstrapAssets,
  type BootstrapAssetPins,
  type BootstrapAssetsPort,
} from '../../app/modules/onboarding/services/bootstrap.service.js';
import type { CommandFactory } from '../../app/modules/onboarding/services/onboarding-worker.service.js';
import { validateAwsConfig, type AwsConfig } from '../../config/app.config.js';
import type { AwsContractBinding, AwsPort } from './aws.port.js';
import type { AmpRemoteWriteFn } from './amp-remote-write.js';
import { AwsSdkAdapter, createAmpRemoteWriter } from './aws-sdk.adapter.js';
import { loadAgentRelease, type AgentRelease } from './release-config.js';

export interface QualifiedMetricContract {
  readonly config: AwsConfig;
  readonly manifest: AwsContractBinding;
  readonly release: AgentRelease;
  readonly orgId: number;
}

export interface QualifiedRuntime extends QualifiedMetricContract {
  readonly assets: BootstrapAssetsPort;
  readonly aws: AwsPort;
  readonly ampRemoteWrite?: AmpRemoteWriteFn;
  readonly command: CommandFactory;
  readonly presetMatches: PresetMatcher;
}

const ECS_CREDENTIAL_PATH =
  /^\/v2\/credentials\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/;
const BLOCKED_CREDENTIAL_ENV = [
  'AWS_PROFILE',
  'AWS_DEFAULT_PROFILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_ROLE_ARN',
];

export async function createQualifiedRuntime(env: NodeJS.ProcessEnv): Promise<QualifiedRuntime> {
  try {
    const snapshot = { ...env };
    if (BLOCKED_CREDENTIAL_ENV.some((key) => snapshot[key] !== undefined)) throw new Error();
    const source = snapshot.INFRAPULSE_AWS_CREDENTIAL_SOURCE;
    const relativeUri = snapshot.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
    if (
      source === undefined
        ? relativeUri !== undefined
        : source !== 'ecs-task' || !relativeUri || !ECS_CREDENTIAL_PATH.test(relativeUri)
    ) {
      throw new Error();
    }

    const config = validateAwsConfig(snapshot);
    const orgId = Number(snapshot.INFRAPULSE_GRAFANA_ORG_ID);
    const credentials =
      relativeUri === undefined
        ? undefined
        : fromHttp({
            awsContainerCredentialsRelativeUri: relativeUri,
            awsContainerCredentialsFullUri: '',
            awsContainerAuthorizationToken: '',
            awsContainerAuthorizationTokenFile: '',
          });
    if (!/^[1-9]\d{0,9}$/.test(snapshot.INFRAPULSE_GRAFANA_ORG_ID ?? '') || !Number.isSafeInteger(orgId)) {
      throw new Error();
    }

    const release = await loadAgentRelease();
    const pins: BootstrapAssetPins = { platforms: {} };
    const manifest: AwsContractBinding = {
      accountId: config.accountId,
      region: config.region,
      deploymentId: config.deploymentId,
      configDocument: config.configDocument,
      configVersion: config.configVersion,
      cleanupDocument: config.cleanupDocument,
      cleanupVersion: config.cleanupVersion,
      presets: [],
    };

    for (const platform of ['linux', 'windows'] as const) {
      const p = release.platforms[platform];
      if (!p) continue;
      manifest.presets.push({
        platform,
        name: p.parameter.name,
        version: String(p.parameter.version),
        hash: p.parameter.sha256,
        configurationVersion: p.revision,
        resources: p.configuration.plugins.flatMap((plugin) =>
          plugin.resources.map(({ id: resId, kind, dimensions }) => ({
            id: resId,
            kind,
            dimensions,
          })),
        ),
        metrics: p.metrics,
      });
      if (config.configVersion && config.cleanupVersion) {
        pins.platforms[platform] = {
          configurationVersion: p.revision,
          presetHash: p.parameter.sha256,
        };
      }
    }

    const assets = await createCanonicalBootstrapAssets(pins);

    const presetMatches: PresetMatcher = (platform, revision, presetHash) => {
      const p = release.platforms[platform];
      return !!p && p.revision === revision && p.parameter.sha256 === presetHash;
    };

    const command: CommandFactory = (a, kind) => {
      const p = release.platforms[a.platform];
      const version = kind === 'Configure' ? config.configVersion : config.cleanupVersion;
      if (!p || !version || !a.binding || a.configurationVersion !== p.revision) return null;
      return {
        identity: {
          serverId: a.serverId,
          nodeId: a.binding.nodeId,
          enrollmentId: a.enrollmentId,
          operationId: randomUUID(),
          platform: a.platform,
          configurationVersion: p.revision,
        },
        kind,
        document: {
          name: kind === 'Configure' ? config.configDocument : config.cleanupDocument,
          version,
        },
        preset: { name: p.parameter.name, version: String(p.parameter.version) },
        previousOperationId: a.previousCommand?.command.identity.operationId ?? null,
      };
    };

    return Object.freeze({
      config,
      release,
      manifest,
      assets,
      command,
      presetMatches,
      orgId,
      aws: new AwsSdkAdapter(config, undefined, undefined, release, credentials),
      ampRemoteWrite: createAmpRemoteWriter(config, credentials),
    });
  } catch {
    throw new Error('Agent runtime unavailable.');
  }
}
