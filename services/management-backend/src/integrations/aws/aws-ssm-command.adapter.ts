import {
  GetCommandInvocationCommand,
  ListCommandInvocationsCommand,
  ListCommandsCommand,
  ListTagsForResourceCommand,
  SendCommandCommand,
} from '@aws-sdk/client-ssm';
import { parseStrictJson } from '../../app/common/pagination.js';
import {
  normalizeDimensions,
  sameDimensionNames,
} from '../../app/modules/onboarding/services/metric-verifier.service.js';
import type { AwsConfig } from '../../config/app.config.js';
import {
  asArray,
  asRecord,
  deepEqual,
  exactKeys,
  fail,
  isNodeId,
  isSha256,
  isUuid,
  matchOwnedTags,
  paginateAws,
  sendAws,
  toErrorCode,
  toIsoStamp,
  withScope,
  type AwsClients,
} from './aws-client.factory.js';
import {
  unknownCommand,
  type AgentCommand,
  type AwsPort,
  type CommandErrorCode,
  type CommandObservation,
  type CommandSummary,
  type NativeResource,
} from './aws.port.js';
import type { AgentRelease } from './release-config.js';

const COMMAND_ERRORS: readonly CommandErrorCode[] = [
  'RELEASE_MISSING',
  'DEPENDENCY_UNAVAILABLE',
  'MANUAL_ADOPTION_REQUIRED',
  'CONFLICT',
  'DECOMMISSIONED',
  'PACKAGE_MISMATCH',
  'CREDENTIAL_SOURCE_UNSAFE',
  'PRESET_FETCH_FAILED',
  'PRESET_MISMATCH',
  'RESOURCE_MISMATCH',
  'CONFIGURE_FAILED',
  'CLEANUP_FAILED',
  'SUMMARY_TOO_LARGE',
  'COMMAND_FAILED',
  'INVALID_SUMMARY',
];

const SUMMARY_KEYS = [
  'serverId',
  'enrollmentId',
  'nodeId',
  'operationId',
  'platform',
  'configurationVersion',
  'step',
  'errorCode',
  'cloudWatchVersion',
  'serviceState',
  'resources',
] as const;

const isTerminalStatus = (v: unknown): boolean =>
  typeof v === 'string' && ['Success', 'Failed', 'Cancelled', 'TimedOut'].includes(v);

export class AwsSsmCommandAdapter {
  constructor(
    private readonly config: AwsConfig,
    private readonly clients: AwsClients,
    private readonly now: () => Date,
    private readonly release: AgentRelease,
  ) {}

  private assertCommand(c: AgentCommand, requireCurrent = true) {
    const i = c.identity;
    const platform = this.release.platforms[i.platform];
    const expectedDoc =
      c.kind === 'Configure' ? this.config.configDocument : this.config.cleanupDocument;
    const expectedVersion =
      c.kind === 'Configure' ? this.config.configVersion : this.config.cleanupVersion;
    const expectedPresetName = `/infrapulse/${this.config.deploymentId}/presets/${i.platform}`;

    if (
      !isUuid(i.serverId) ||
      !isUuid(i.enrollmentId) ||
      !isUuid(i.operationId) ||
      i.operationId === i.enrollmentId ||
      !isNodeId(i.nodeId) ||
      !isSha256(i.configurationVersion) ||
      (requireCurrent && (!platform || platform.revision !== i.configurationVersion)) ||
      !['Configure', 'Cleanup'].includes(c.kind) ||
      (c.previousOperationId !== null &&
        (!isUuid(c.previousOperationId) || c.previousOperationId === i.operationId)) ||
      c.document.name !== expectedDoc ||
      (requireCurrent && c.document.version !== expectedVersion) ||
      !/^[1-9]\d{0,9}$/.test(c.document.version) ||
      Number(c.document.version) > 2_147_483_647 ||
      c.preset.name !== expectedPresetName ||
      !/^[1-9]\d{0,6}$/.test(c.preset.version) ||
      Number(c.preset.version) > 1_000_000 ||
      (requireCurrent &&
        (!platform ||
          c.preset.name !== platform.parameter.name ||
          c.preset.version !== String(platform.parameter.version)))
    ) {
      fail('invalid_input');
    }
    return platform!;
  }

  private parameters(c: AgentCommand) {
    const i = c.identity;
    return {
      ServerId: [i.serverId],
      EnrollmentId: [i.enrollmentId],
      ManagedNodeId: [i.nodeId],
      OperationId: [i.operationId],
      PreviousOperationId: [c.previousOperationId ?? ''],
      Platform: [i.platform],
      ConfigurationVersion: [i.configurationVersion],
      PresetName: [c.preset.name],
      PresetVersion: [c.preset.version],
    };
  }

  private comment(c: AgentCommand): string {
    return `InfraPulse:${c.kind}:${c.identity.operationId}`;
  }

  private assertOwnedInstance(c: AgentCommand, signal: AbortSignal) {
    return sendAws(
      this.clients.read,
      new ListTagsForResourceCommand({
        ResourceType: 'ManagedInstance',
        ResourceId: c.identity.nodeId,
      }),
      signal,
    ).then((tags) => {
      if (!matchOwnedTags(this.config, tags.TagList, c.identity)) fail('conflict');
    });
  }

  private matchCommand(
    raw: unknown,
    c: AgentCommand,
  ): Record<string, unknown> & { CommandId: string } {
    const r = asRecord(raw);
    const expected = this.parameters(c);
    const actual = exactKeys(r.Parameters, Object.keys(expected));
    if (
      !isUuid(r.CommandId) ||
      r.DocumentName !== c.document.name ||
      r.DocumentVersion !== c.document.version ||
      !deepEqual(r.InstanceIds, [c.identity.nodeId]) ||
      (r.Targets !== undefined && !deepEqual(r.Targets, [])) ||
      r.Comment !== this.comment(c) ||
      Object.keys(expected).some(
        (k) => !deepEqual(actual[k], expected[k as keyof typeof expected]),
      )
    ) {
      fail('conflict');
    }
    return r as Record<string, unknown> & { CommandId: string };
  }

  private validateTimestamps(
    requestedAt: string | null,
    startedAt: string | null,
    finishedAt: string | null,
  ) {
    if (
      requestedAt &&
      startedAt &&
      Date.parse(startedAt) < Date.parse(requestedAt) - 30_000
    ) {
      fail('invalid_response');
    }
    if (
      finishedAt &&
      (!startedAt ||
        Date.parse(finishedAt) < Date.parse(startedAt) ||
        Date.parse(finishedAt) > +this.now() + 30_000)
    ) {
      fail('invalid_response');
    }
  }

  private parseSummary(output: unknown, c: AgentCommand): CommandSummary {
    if (typeof output !== 'string' || Buffer.byteLength(output) > 16_384) fail('invalid_response');
    const r = exactKeys(parseStrictJson(Buffer.from(output)), SUMMARY_KEYS);
    for (const k of Object.keys(c.identity) as (keyof AgentCommand['identity'])[]) {
      if (r[k] !== c.identity[k]) fail('conflict');
    }
    if (
      typeof r.step !== 'string' ||
      !['prepare', 'configure', 'cleanup'].includes(r.step) ||
      (r.errorCode !== null && !COMMAND_ERRORS.includes(r.errorCode as CommandErrorCode)) ||
      (r.cloudWatchVersion !== null &&
        (typeof r.cloudWatchVersion !== 'string' ||
          !/^\d+\.\d+\.\d+(?:\.\d+|b\d+)?$/.test(r.cloudWatchVersion))) ||
      (r.serviceState !== null &&
        (typeof r.serviceState !== 'string' ||
          !['running', 'stopped', 'failed'].includes(r.serviceState)))
    ) {
      fail('invalid_response');
    }
    const allowedResources = this.assertCommand(c).configuration.plugins.flatMap((p) => p.resources);
    const resources = asArray(r.resources, 32).map((v) => {
      const x = exactKeys(v, ['id', 'kind', 'dimensions']);
      const expected = allowedResources.find((p) => p.id === x.id);
      if (
        !expected ||
        x.kind !== expected.kind ||
        !sameDimensionNames(x.dimensions as NativeResource['dimensions'], expected.dimensions)
      ) {
        fail('invalid_response');
      }
      return {
        id: expected.id,
        kind: expected.kind,
        dimensions: normalizeDimensions(x.dimensions as NativeResource['dimensions']),
      };
    });
    if (new Set(resources.map((res) => res.id)).size !== resources.length) fail('invalid_response');
    return {
      ...c.identity,
      step: r.step as CommandSummary['step'],
      errorCode: r.errorCode as CommandErrorCode | null,
      cloudWatchVersion: r.cloudWatchVersion as string | null,
      serviceState: r.serviceState as CommandSummary['serviceState'],
      resources,
    };
  }

  readonly sendCommand = async (
    c: AgentCommand,
    signal: AbortSignal,
  ): ReturnType<AwsPort['sendCommand']> => {
    let dispatched = false;
    try {
      this.assertCommand(c);
      return await withScope(signal, 5000, async (s) => {
        await this.assertOwnedInstance(c, s);
        const rows = await paginateAws(
          this.clients.read,
          s,
          (t) =>
            new ListCommandsCommand({
              InstanceId: c.identity.nodeId,
              MaxResults: 50,
              NextToken: t,
            }),
          'Commands',
        );
        for (const value of rows) {
          const r = asRecord(value);
          if (r.Comment === this.comment(c)) fail('conflict');
          if (
            typeof r.DocumentName === 'string' &&
            [this.config.configDocument, this.config.cleanupDocument].includes(r.DocumentName) &&
            !isTerminalStatus(r.Status)
          ) {
            fail('conflict');
          }
        }
        if (s.aborted) fail('aborted');
        dispatched = true;
        const r = await sendAws(
          this.clients.mutation,
          new SendCommandCommand({
            DocumentName: c.document.name,
            DocumentVersion: c.document.version,
            InstanceIds: [c.identity.nodeId],
            Parameters: this.parameters(c),
            Comment: this.comment(c),
            TimeoutSeconds: 1200,
            MaxConcurrency: '1',
            MaxErrors: '0',
          }),
          s,
        );
        return { kind: 'Known', commandId: this.matchCommand(r.Command, c).CommandId };
      });
    } catch (e) {
      return { kind: dispatched ? 'Ambiguous' : 'Error', code: toErrorCode(e) };
    }
  };

  readonly readCommand = async (
    c: AgentCommand,
    id: string | null,
    signal: AbortSignal,
  ): Promise<CommandObservation> => {
    try {
      this.assertCommand(c, false);
      if (id !== null && !isUuid(id)) fail('invalid_input');
      return await withScope(signal, 5000, async (s) => {
        await this.assertOwnedInstance(c, s);
        const raw = await paginateAws(
          this.clients.read,
          s,
          (t) =>
            new ListCommandsCommand({
              ...(id
                ? { CommandId: id }
                : {
                    InstanceId: c.identity.nodeId,
                    Filters: [{ key: 'DocumentName', value: c.document.name }],
                  }),
              MaxResults: 50,
              NextToken: t,
            }),
          'Commands',
        );
        const matches = raw
          .map(asRecord)
          .filter((r) => (id ? r.CommandId === id : r.Comment === this.comment(c)));
        if (matches.length !== 1) return unknownCommand(id);

        const r = this.matchCommand(matches[0], c);
        const commandId = r.CommandId;
        const invocations = await paginateAws(
          this.clients.read,
          s,
          (t) =>
            new ListCommandInvocationsCommand({
              CommandId: commandId,
              InstanceId: c.identity.nodeId,
              Details: true,
              MaxResults: 50,
              NextToken: t,
            }),
          'CommandInvocations',
        );
        if (invocations.length !== 1) return unknownCommand(commandId);

        const inv = asRecord(invocations[0]);
        if (
          inv.CommandId !== commandId ||
          inv.InstanceId !== c.identity.nodeId ||
          inv.DocumentName !== c.document.name ||
          inv.DocumentVersion !== c.document.version
        ) {
          fail('conflict');
        }

        const awsStatus =
          r.Status === inv.Status && typeof inv.Status === 'string' ? inv.Status : 'Unknown';
        const status: CommandObservation['status'] =
          awsStatus === 'Delayed'
            ? 'Pending'
            : ['Pending', 'InProgress', 'Success', 'Failed', 'Cancelled', 'TimedOut'].includes(
                  awsStatus,
                )
              ? (awsStatus as CommandObservation['status'])
              : 'Unknown';

        const result: CommandObservation = {
          ...unknownCommand(commandId),
          status,
          requestedAt: toIsoStamp(r.RequestedDateTime),
        };
        const plugin =
          (c.kind === 'Configure' ? 'configure' : 'cleanup') +
          (c.identity.platform === 'linux' ? 'Linux' : 'Windows');
        const plugins = asArray(inv.CommandPlugins ?? [], 8).map(asRecord);
        const finalPlugin = plugins.find((p) => p.Name === plugin);
        const failedPlugin = plugins.find(
          (p) =>
            typeof p.Status === 'string' && ['Failed', 'TimedOut', 'Cancelled'].includes(p.Status),
        );
        const selected = failedPlugin ?? finalPlugin;
        const selectedName = typeof selected?.Name === 'string' ? selected.Name : '';

        result.step = selected
          ? selectedName.startsWith('install')
            ? 'install'
            : selectedName.startsWith('prepare')
              ? 'prepare'
              : c.kind === 'Cleanup'
                ? 'cleanup'
                : 'configure'
          : null;
        result.startedAt = selected ? toIsoStamp(selected.ResponseStartDateTime) : null;
        result.finishedAt = selected ? toIsoStamp(selected.ResponseFinishDateTime) : null;
        this.validateTimestamps(result.requestedAt, result.startedAt, result.finishedAt);

        if (
          finalPlugin?.Status === 'Success' &&
          status === 'Success' &&
          this.release.platforms[c.identity.platform]?.revision === c.identity.configurationVersion
        ) {
          const output = await sendAws(
            this.clients.read,
            new GetCommandInvocationCommand({
              CommandId: commandId,
              InstanceId: c.identity.nodeId,
              PluginName: plugin,
            }),
            s,
          );
          if (
            output.CommandId !== commandId ||
            output.InstanceId !== c.identity.nodeId ||
            output.DocumentName !== c.document.name ||
            output.DocumentVersion !== c.document.version ||
            output.PluginName !== plugin ||
            output.Status !== 'Success' ||
            output.ResponseCode !== 0 ||
            output.StandardErrorContent !== ''
          ) {
            fail('invalid_response');
          }
          try {
            const summary = this.parseSummary(output.StandardOutputContent, c);
            if (
              summary.step !== (c.kind === 'Configure' ? 'configure' : 'cleanup') ||
              summary.errorCode !== null ||
              (c.kind === 'Configure' &&
                summary.cloudWatchVersion !== this.assertCommand(c).alloy.version)
            ) {
              fail('invalid_response');
            }
            const startedAt = toIsoStamp(output.ExecutionStartDateTime);
            const finishedAt = toIsoStamp(output.ExecutionEndDateTime);
            this.validateTimestamps(result.requestedAt, startedAt, finishedAt);
            Object.assign(result, {
              step: summary.step,
              errorCode: summary.errorCode,
              cloudWatchVersion: summary.cloudWatchVersion,
              serviceState: summary.serviceState,
              resources: summary.resources,
              startedAt,
              finishedAt,
            });
          } catch {
            result.errorCode = 'INVALID_SUMMARY';
          }
        } else if (isTerminalStatus(status)) {
          result.errorCode = 'COMMAND_FAILED';
        }
        return result;
      });
    } catch {
      return { ...unknownCommand(id), errorCode: 'DEPENDENCY_UNAVAILABLE' };
    }
  };
}
