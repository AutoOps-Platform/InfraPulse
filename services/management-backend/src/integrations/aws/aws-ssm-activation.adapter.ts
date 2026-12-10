import {
  CreateActivationCommand,
  DeleteActivationCommand,
  DeregisterManagedInstanceCommand,
  DescribeActivationsCommand,
  DescribeInstanceInformationCommand,
  ListTagsForResourceCommand,
} from '@aws-sdk/client-ssm';
import type { AwsConfig } from '../../config/app.config.js';
import {
  asRecord,
  buildOwnedTags,
  fail,
  isAsciiText,
  isNodeId,
  isUuid,
  isValidDate,
  matchOwnedTags,
  paginateAws,
  sendAws,
  toErrorCode,
  toIsoStamp,
  withScope,
  type AwsClients,
} from './aws-client.factory.js';
import {
  emptyAgent,
  type ActivationIntent,
  type ActivationMatch,
  type ActivationMetadata,
  type AgentMetadata,
  type CreateActivationResult,
  type MutationResult,
  type NodeIdentity,
  type NodeMatch,
} from './aws.port.js';

const DESCRIPTION_RE =
  /^InfraPulse:v1:(linux|windows):([1-9]\d{0,9}):([a-f0-9-]{36}):([a-f0-9-]{36})$/;
const ACTIVATION_CODE_RE = /^[A-Za-z0-9+/=_-]{1,250}$/;

export class AwsSsmActivationAdapter {
  constructor(
    private readonly config: AwsConfig,
    private readonly clients: AwsClients,
    private readonly now: () => Date,
  ) {}

  private description(
    i: Pick<ActivationIntent, 'platform' | 'generation' | 'serverId' | 'enrollmentId'>,
  ): string {
    return `InfraPulse:v1:${i.platform}:${i.generation}:${i.serverId}:${i.enrollmentId}`;
  }

  private assertIntent(i: ActivationIntent): void {
    if (
      !isUuid(i.serverId) ||
      !isUuid(i.enrollmentId) ||
      !Number.isInteger(i.generation) ||
      i.generation < 1 ||
      i.generation > 2_147_483_647 ||
      !['linux', 'windows'].includes(i.platform) ||
      !isValidDate(i.expiresAt)
    ) {
      fail('invalid_input');
    }
  }

  private async listOwnedActivations(
    signal: AbortSignal,
    activationId?: string,
  ): Promise<ActivationMetadata[]> {
    const raw = await paginateAws(
      this.clients.read,
      signal,
      (token) =>
        new DescribeActivationsCommand({
          Filters: [
            {
              FilterKey: activationId ? 'ActivationIds' : 'IamRole',
              FilterValues: [activationId ?? this.config.roleName],
            },
          ],
          MaxResults: 50,
          NextToken: token,
        }),
      'ActivationList',
    );

    const result: ActivationMetadata[] = [];
    for (const value of raw) {
      const a = asRecord(value);
      const owner = matchOwnedTags(this.config, a.Tags);
      if (!owner || a.IamRole !== this.config.roleName) continue;
      const m = typeof a.Description === 'string' ? DESCRIPTION_RE.exec(a.Description) : null;
      if (
        !isUuid(a.ActivationId) ||
        (activationId && a.ActivationId !== activationId) ||
        !m ||
        Number(m[2]) > 2_147_483_647 ||
        m[3] !== owner.serverId ||
        m[4] !== owner.enrollmentId ||
        !isValidDate(a.ExpirationDate) ||
        a.RegistrationLimit !== 1 ||
        !Number.isInteger(a.RegistrationsCount) ||
        Number(a.RegistrationsCount) < 0 ||
        Number(a.RegistrationsCount) > 1
      ) {
        fail('invalid_response');
      }
      result.push({
        ...owner,
        id: a.ActivationId,
        generation: Number(m[2]),
        platform: m[1] as ActivationIntent['platform'],
        expiresAt: a.ExpirationDate,
        registrations: Number(a.RegistrationsCount),
      });
    }
    if (new Set(result.map((a) => a.id)).size !== result.length) fail('conflict');
    return result;
  }

  private toAgentMetadata(n: Record<string, unknown>): AgentMetadata {
    const bounded = (v: unknown, max = 128) => (isAsciiText(v, max) ? v : null);
    return {
      ...emptyAgent(),
      nodeId: isNodeId(n.InstanceId) ? n.InstanceId : null,
      hostname: bounded(n.ComputerName, 255),
      ipAddress: bounded(n.IPAddress, 64),
      osVersion: bounded(n.PlatformVersion),
      ssmStatus:
        typeof n.PingStatus === 'string' &&
        ['Online', 'ConnectionLost', 'Inactive'].includes(n.PingStatus)
          ? (n.PingStatus as AgentMetadata['ssmStatus'])
          : null,
      ssmAgentVersion: bounded(n.AgentVersion),
      ssmLastPingAt: toIsoStamp(n.LastPingDateTime),
      observedAt: this.now().toISOString(),
    };
  }

  private async verifyOwnedNode(
    n: Record<string, unknown>,
    identity: Pick<NodeIdentity, 'activationId' | 'serverId' | 'enrollmentId' | 'platform'>,
    signal: AbortSignal,
  ): Promise<string> {
    if (
      !isNodeId(n.InstanceId) ||
      n.ActivationId !== identity.activationId ||
      n.ResourceType !== 'ManagedInstance' ||
      n.IamRole !== this.config.roleName ||
      (identity.platform === 'linux' ? n.PlatformType !== 'Linux' : n.PlatformType !== 'Windows')
    ) {
      fail('conflict');
    }
    const tags = await sendAws(
      this.clients.read,
      new ListTagsForResourceCommand({
        ResourceType: 'ManagedInstance',
        ResourceId: n.InstanceId,
      }),
      signal,
    );
    if (!matchOwnedTags(this.config, tags.TagList, identity)) fail('conflict');
    return n.InstanceId;
  }

  readonly createActivation = async (
    intent: ActivationIntent,
    signal: AbortSignal,
  ): Promise<CreateActivationResult> => {
    let dispatched = false;
    try {
      this.assertIntent(intent);
      const nowMs = +this.now();
      if (+intent.expiresAt <= nowMs || +intent.expiresAt > nowMs + 3_600_000) {
        fail('invalid_input');
      }
      const r = await withScope(signal, 2500, async (s) => {
        if (s.aborted) fail('aborted');
        dispatched = true;
        return sendAws(
          this.clients.mutation,
          new CreateActivationCommand({
            Description: this.description(intent),
            IamRole: this.config.roleName,
            RegistrationLimit: 1,
            ExpirationDate: intent.expiresAt,
            Tags: buildOwnedTags(this.config, intent),
          }),
          s,
        );
      });
      if (
        !isUuid(r.ActivationId) ||
        typeof r.ActivationCode !== 'string' ||
        !ACTIVATION_CODE_RE.test(r.ActivationCode)
      ) {
        fail('invalid_response');
      }
      return {
        kind: 'Known',
        id: r.ActivationId,
        code: r.ActivationCode,
        expiresAt: new Date(intent.expiresAt),
      };
    } catch (e) {
      const code = toErrorCode(e);
      return {
        kind: code === 'permission_denied' ? 'Denied' : !dispatched ? 'Invalid' : 'Ambiguous',
        code,
      };
    }
  };

  readonly findActivations = async (
    intent: ActivationIntent,
    signal: AbortSignal,
  ): Promise<ActivationMatch> => {
    try {
      this.assertIntent(intent);
      const matches = (
        await withScope(signal, 5000, (s) => this.listOwnedActivations(s))
      ).filter(
        (a) =>
          this.description(a) === this.description(intent) && +a.expiresAt === +intent.expiresAt,
      );
      if (matches.length === 0) return { kind: 'None' };
      if (matches.length === 1) return { kind: 'One', activation: matches[0] };
      return { kind: 'Ambiguous', code: 'conflict' };
    } catch (e) {
      return { kind: 'Ambiguous', code: toErrorCode(e) };
    }
  };

  readonly findNodesByActivation = async (id: string, signal: AbortSignal): Promise<NodeMatch> => {
    try {
      if (!isUuid(id)) fail('invalid_input');
      return await withScope(signal, 5000, async (s) => {
        const activations = await this.listOwnedActivations(s, id);
        if (activations.length !== 1) fail('conflict');
        const a = activations[0];
        const nodes = await paginateAws(
          this.clients.read,
          s,
          (t) =>
            new DescribeInstanceInformationCommand({
              Filters: [{ Key: 'ActivationIds', Values: [id] }],
              MaxResults: 50,
              NextToken: t,
            }),
          'InstanceInformationList',
        );
        if (nodes.length > 1) fail('conflict');
        if (!nodes.length) return { kind: 'None' };
        const n = asRecord(nodes[0]);
        const instanceId = await this.verifyOwnedNode(n, { ...a, activationId: id }, s);
        return {
          kind: 'One',
          node: {
            nodeId: instanceId,
            activationId: id,
            serverId: a.serverId,
            enrollmentId: a.enrollmentId,
            generation: a.generation,
            platform: a.platform,
            metadata: this.toAgentMetadata(n),
          },
        };
      });
    } catch (e) {
      return { kind: 'Ambiguous', code: toErrorCode(e) };
    }
  };

  readonly observeNode = async (
    binding: Pick<NodeIdentity, 'nodeId' | 'activationId' | 'serverId' | 'enrollmentId' | 'platform'>,
    signal: AbortSignal,
  ): Promise<AgentMetadata | null> => {
    if (
      !isNodeId(binding.nodeId) ||
      !isUuid(binding.activationId) ||
      !isUuid(binding.serverId) ||
      !isUuid(binding.enrollmentId) ||
      !['linux', 'windows'].includes(binding.platform)
    ) {
      fail('invalid_input');
    }
    return withScope(signal, 5000, async (s) => {
      const nodes = await paginateAws(
        this.clients.read,
        s,
        (t) =>
          new DescribeInstanceInformationCommand({
            Filters: [{ Key: 'InstanceIds', Values: [binding.nodeId] }],
            MaxResults: 50,
            NextToken: t,
          }),
        'InstanceInformationList',
      );
      if (nodes.length !== 1) return null;
      const n = asRecord(nodes[0]);
      if (n.InstanceId !== binding.nodeId) fail('conflict');
      await this.verifyOwnedNode(n, binding, s);
      return this.toAgentMetadata(n);
    });
  };

  readonly deleteUnusedActivation = async (
    id: string,
    signal: AbortSignal,
  ): Promise<MutationResult> => {
    let sent = false;
    try {
      if (!isUuid(id)) fail('invalid_input');
      return await withScope(signal, 5000, async (s) => {
        const before = await this.listOwnedActivations(s, id);
        if (before.length !== 1 || before[0].registrations !== 0) fail('conflict');
        const nodes = await paginateAws(
          this.clients.read,
          s,
          (t) =>
            new DescribeInstanceInformationCommand({
              Filters: [{ Key: 'ActivationIds', Values: [id] }],
              MaxResults: 50,
              NextToken: t,
            }),
          'InstanceInformationList',
        );
        const latest = await this.listOwnedActivations(s, id);
        if (
          nodes.length ||
          latest.length !== 1 ||
          latest[0].registrations !== 0 ||
          this.description(latest[0]) !== this.description(before[0]) ||
          +latest[0].expiresAt !== +before[0].expiresAt
        ) {
          fail('conflict');
        }
        sent = true;
        await sendAws(this.clients.mutation, new DeleteActivationCommand({ ActivationId: id }), s);
        return { kind: 'Known' };
      });
    } catch (e) {
      return { kind: sent ? 'Ambiguous' : 'Error', code: toErrorCode(e) };
    }
  };

  readonly deregisterNode = async (
    binding: Pick<NodeIdentity, 'nodeId' | 'activationId' | 'serverId' | 'enrollmentId' | 'platform'>,
    signal: AbortSignal,
  ): Promise<MutationResult> => {
    let sent = false;
    try {
      if (!(await this.observeNode(binding, signal))) fail('conflict');
      sent = true;
      await sendAws(
        this.clients.mutation,
        new DeregisterManagedInstanceCommand({ InstanceId: binding.nodeId }),
        signal,
      );
      return { kind: 'Known' };
    } catch (e) {
      return { kind: sent ? 'Ambiguous' : 'Error', code: toErrorCode(e) };
    }
  };
}
