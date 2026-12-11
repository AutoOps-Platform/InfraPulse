import type { AwsConfig } from '../../config/app.config.js';
import { AwsAmpMetricsAdapter } from './aws-amp-metrics.adapter.js';
import { AwsBootstrapS3Adapter } from './aws-bootstrap-s3.adapter.js';
import {
  createAwsClients,
  type AwsClients,
  type ContainerCredentials,
} from './aws-client.factory.js';
import { AwsSsmActivationAdapter } from './aws-ssm-activation.adapter.js';
import { AwsSsmCommandAdapter } from './aws-ssm-command.adapter.js';
import { AwsSsmRemediationAdapter } from './aws-ssm-remediation.adapter.js';
import type { AwsPort } from './aws.port.js';
import type { AgentRelease } from './release-config.js';

export {
  createAmpRemoteWriter,
  createAwsClients,
  type AwsClients,
  type AwsCommand,
  type AwsSender,
} from './aws-client.factory.js';

export class AwsSdkAdapter implements AwsPort {
  private readonly activations: AwsSsmActivationAdapter;
  private readonly commands: AwsSsmCommandAdapter;
  private readonly remediation: AwsSsmRemediationAdapter;
  private readonly bootstrap: AwsBootstrapS3Adapter;
  private readonly metrics: AwsAmpMetricsAdapter;

  constructor(
    config: AwsConfig,
    clients: AwsClients | undefined,
    now: () => Date = () => new Date(),
    release: AgentRelease = { schemaVersion: 1, platforms: {} },
    credentials?: ContainerCredentials,
  ) {
    const resolved = clients ?? createAwsClients(config, credentials);
    this.activations = new AwsSsmActivationAdapter(config, resolved, now);
    this.commands = new AwsSsmCommandAdapter(config, resolved, now, release);
    this.remediation = new AwsSsmRemediationAdapter(config, resolved);
    this.bootstrap = new AwsBootstrapS3Adapter(config, resolved, now);
    this.metrics = new AwsAmpMetricsAdapter(config, resolved, release);

    this.createActivation = this.activations.createActivation;
    this.findActivations = this.activations.findActivations;
    this.findNodesByActivation = this.activations.findNodesByActivation;
    this.observeNode = this.activations.observeNode;
    this.deleteUnusedActivation = this.activations.deleteUnusedActivation;
    this.deregisterNode = this.activations.deregisterNode;
    this.sendCommand = this.commands.sendCommand;
    this.readCommand = this.commands.readCommand;
    this.executeRemediation = this.remediation.executeRemediation;
    this.publishBootstrapArtifact = this.bootstrap.publishBootstrapArtifact;
    this.deleteBootstrapArtifact = this.bootstrap.deleteBootstrapArtifact;
    this.readMetrics = this.metrics.readMetrics;
  }

  readonly createActivation: AwsPort['createActivation'];
  readonly findActivations: AwsPort['findActivations'];
  readonly findNodesByActivation: AwsPort['findNodesByActivation'];
  readonly observeNode: AwsPort['observeNode'];
  readonly deleteUnusedActivation: AwsPort['deleteUnusedActivation'];
  readonly deregisterNode: AwsPort['deregisterNode'];
  readonly sendCommand: AwsPort['sendCommand'];
  readonly readCommand: AwsPort['readCommand'];
  readonly executeRemediation: NonNullable<AwsPort['executeRemediation']>;
  readonly publishBootstrapArtifact: AwsPort['publishBootstrapArtifact'];
  readonly deleteBootstrapArtifact: AwsPort['deleteBootstrapArtifact'];
  readonly readMetrics: AwsPort['readMetrics'];
}
