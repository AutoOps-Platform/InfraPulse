import type { AgentAvailability } from '../../../../config/app.config.js';
import type { Prisma } from '../../../../generated/prisma/client.js';
import {
  emptyAgent,
  type AgentMetadata,
  type CommandObservation,
} from '../../../../integrations/aws/aws.port.js';
import { ApiError } from '../../../common/errors.js';
import { HASH_PATTERN } from '../../../common/pagination.js';
import {
  ALERT_SYNC_STATES,
  BINDING_STATES,
  ONBOARDING_ERROR_CODES,
  ONBOARDING_STAGES,
  ONBOARDING_STATES,
  type AlertSyncState,
  type BindingState,
  type OnboardingProgress,
} from '../../onboarding/dto/onboarding.dto.js';
import { classifyHealth, exact, isoTime } from '../../onboarding/services/metric-verifier.service.js';
import type { DashboardContext, ServerDto, serverSelect } from '../dto/servers.dto.js';

type ServerRow = Prisma.ServerGetPayload<{ select: typeof serverSelect }>;

function toIsoTimestamp(value: Date | null | undefined): string | null {
  return value instanceof Date &&
    Number.isFinite(value.getTime()) &&
    value.getUTCFullYear() >= 0 &&
    value.getUTCFullYear() <= 9999
    ? value.toISOString()
    : null;
}

function narrowChoice<T extends string>(value: string, choices: readonly T[]): T {
  const found = choices.find((item) => item === value);
  if (!found) throw new ApiError('dependency_unavailable');
  return found;
}

function projectDashboardContext(row: ServerRow, now: Date): DashboardContext | null {
  try {
    const a = row.onboarding_attempts[0];
    const b = row.managed_node_bindings[0];
    if (
      row.archived_at !== null ||
      row.onboarding_state !== 'Success' ||
      !a ||
      a.state !== 'Success' ||
      a.stage !== 'Complete' ||
      a.generation !== row.onboarding_generation ||
      !b ||
      b.state !== 'Active' ||
      b.server_id !== row.id ||
      b.generation !== a.generation ||
      b.enrollment_id !== a.enrollment_id ||
      b.platform !== row.os ||
      !/^\d{12}$/.test(b.account_id) ||
      !/^[a-z]{2}-[a-z]+-\d$/.test(b.region) ||
      !/^mi-[a-f0-9]{17}$/.test(b.managed_node_id) ||
      !HASH_PATTERN.test(a.desired_preset_hash) ||
      b.desired_preset_hash !== a.desired_preset_hash ||
      !a.configuration_version ||
      !HASH_PATTERN.test(a.configuration_version) ||
      !a.config_applied_at ||
      !a.verified_observation
    ) {
      return null;
    }

    const r = exact(a.verified_observation, ['identity', 'commandId', 'finishedAt', 'resources']);
    const identity = exact(r.identity, [
      'serverId',
      'nodeId',
      'enrollmentId',
      'operationId',
      'platform',
      'configurationVersion',
    ]);
    const command = a.command_intent as { kind?: string; identity?: Record<string, unknown> } | null;
    const observation = a.command_observation as CommandObservation | null;

    if (
      identity.serverId !== row.id ||
      identity.enrollmentId !== a.enrollment_id ||
      identity.nodeId !== b.managed_node_id ||
      identity.platform !== row.os ||
      identity.configurationVersion !== a.configuration_version ||
      command?.kind !== 'Configure' ||
      !command.identity ||
      Object.keys(identity).some((k) => command.identity![k] !== identity[k]) ||
      observation?.status !== 'Success' ||
      observation.errorCode !== null ||
      observation.serviceState !== 'running' ||
      observation.commandId !== r.commandId ||
      !isoTime(r.finishedAt) ||
      observation.finishedAt !== r.finishedAt ||
      r.finishedAt !== toIsoTimestamp(a.config_applied_at) ||
      +a.config_applied_at > +now ||
      !Array.isArray(r.resources) ||
      r.resources.length < 1 ||
      r.resources.length > 32
    ) {
      return null;
    }

    const resources = r.resources.map((item: unknown) => {
      const res = exact(item, ['id', 'kind', 'dimensions']);
      if (
        !['cpu', 'memory', 'filesystem', 'interface'].includes(String(res.kind)) ||
        typeof res.id !== 'string' ||
        !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(res.id) ||
        !Array.isArray(res.dimensions) ||
        res.dimensions.length < 1 ||
        res.dimensions.length > 10
      ) {
        throw new Error();
      }
      const dimensions = res.dimensions.map((dim: unknown) => {
        const d = exact(dim, ['name', 'value']);
        if (
          typeof d.name !== 'string' ||
          !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(d.name) ||
          /hash|time|activation|code|secret|token|credential/i.test(d.name) ||
          ['ServerId', 'ManagedNodeId', 'EnrollmentId'].includes(d.name) ||
          typeof d.value !== 'string' ||
          !/^[\x20-\x7e]{1,256}$/.test(d.value) ||
          d.value.includes('${')
        ) {
          throw new Error();
        }
        return { name: d.name, value: d.value };
      });
      if (new Set(dimensions.map((d) => d.name)).size !== dimensions.length) throw new Error();
      return { id: res.id, dimensions };
    });

    if (new Set(resources.map((res) => res.id)).size !== resources.length) return null;
    return {
      serverId: row.id,
      nodeId: b.managed_node_id,
      enrollmentId: b.enrollment_id,
      generation: b.generation,
      platform: row.os as 'linux' | 'windows',
      presetHash: b.desired_preset_hash,
      state: 'Active',
      resources,
    };
  } catch {
    return null;
  }
}

export function serverDto(
  row: ServerRow,
  now: Date = new Date(),
  availability: AgentAvailability = {
    available: false,
    configurationVersion: null,
    reason: 'release_missing',
  },
): ServerDto {
  const {
    onboarding_attempts: attempts,
    managed_node_bindings: bindings,
    onboarding_state,
    onboarding_generation,
    ...inventory
  } = row;
  const attempt = attempts[0];
  const candidate = bindings[0];
  const binding =
    candidate?.generation === onboarding_generation &&
    candidate.enrollment_id === attempt?.enrollment_id
      ? candidate
      : undefined;
  const alert = binding?.alert_receipt;

  const bindingState: BindingState = binding
    ? narrowChoice(binding.state, BINDING_STATES)
    : 'Retired';

  if (
    attempt
      ? attempt.generation !== onboarding_generation || attempt.state !== onboarding_state
      : onboarding_generation !== 0 || onboarding_state !== 'Pending'
  ) {
    throw new ApiError('dependency_unavailable');
  }

  const sampleAt = toIsoTimestamp(binding?.last_observed_sample_at);
  const queryAt = toIsoTimestamp(binding?.last_successful_query_at);
  const health = classifyHealth({
    now,
    bindingState,
    queryStatus: binding && binding.monitoring_health !== 'Unknown' ? 'Complete' : 'Never',
    lastObservedSampleAt: sampleAt === null ? null : new Date(sampleAt),
    lastSuccessfulQueryAt: queryAt === null ? null : new Date(queryAt),
  });

  const onboarding: OnboardingProgress = {
    serverId: row.id,
    availability,
    agent: attempt?.agent_metadata
      ? (attempt.agent_metadata as unknown as AgentMetadata)
      : emptyAgent(),
    attemptId: attempt?.id ?? null,
    enrollmentId: attempt?.enrollment_id ?? null,
    generation: onboarding_generation,
    state: narrowChoice(onboarding_state, ONBOARDING_STATES),
    stage: attempt ? narrowChoice(attempt.stage, ONBOARDING_STAGES) : 'AwaitingBootstrap',
    bindingState: binding ? bindingState : null,
    expiresAt: toIsoTimestamp(attempt?.activation_expires_at),
    nextRunAt: toIsoTimestamp(attempt?.next_run_at),
    errorCode:
      attempt?.error_code === null || attempt?.error_code === undefined
        ? null
        : narrowChoice(attempt.error_code, ONBOARDING_ERROR_CODES),
    monitoring: {
      health,
      lastObservedSampleAt: health === 'Unknown' && sampleAt === null ? null : sampleAt,
      lastSuccessfulQueryAt: health === 'Unknown' && queryAt === null ? null : queryAt,
    },
    alertSync: alert
      ? {
          state: narrowChoice(alert.state, ALERT_SYNC_STATES) as AlertSyncState,
          generation: alert.generation,
          desiredHash: alert.desired_hash,
          syncedAt: toIsoTimestamp(alert.synced_at),
        }
      : {
          state: 'Pending',
          generation: onboarding_generation,
          desiredHash: null,
          syncedAt: null,
        },
  };

  const observation = attempt?.command_observation as unknown as CommandObservation | null;
  return {
    ...inventory,
    onboarding,
    alertRuleUids:
      alert?.state === 'Synced' &&
      alert.generation === onboarding_generation &&
      Array.isArray(alert.owned_uids)
        ? alert.owned_uids
            .filter((v): v is string => typeof v === 'string' && /^ip_[a-f0-9]{32}_[a-z0-9]{4}$/.test(v))
            .slice(0, 32)
        : [],
    configuration: {
      version: attempt?.configuration_version ?? null,
      status: observation?.status ?? null,
      requestedAt: observation?.requestedAt ?? null,
      startedAt: observation?.startedAt ?? null,
      finishedAt: observation?.finishedAt ?? null,
    },
    dashboardContext: projectDashboardContext(row, now),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    archived_at: row.archived_at?.toISOString() ?? null,
  };
}
