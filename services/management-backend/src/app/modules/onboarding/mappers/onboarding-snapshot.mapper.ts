import {
  Prisma,
  type ManagedNodeBinding,
  type OnboardingAttempt,
} from '../../../../generated/prisma/client.js';
import {
  emptyAgent,
  type AgentCommand,
  type AgentMetadata,
  type CommandObservation,
} from '../../../../integrations/aws/aws.port.js';
import { ApiError } from '../../../common/errors.js';
import { databaseNow, lockServer, type Tx } from '../../../prisma/prisma.service.js';
import type { AuditEvent } from '../../audit/dto/audit.dto.js';
import type { AuditService } from '../../audit/services/audit.service.js';
import {
  BINDING_STATES,
  MONITORING_HEALTH,
  ONBOARDING_ERROR_CODES,
  ONBOARDING_STAGES,
  ONBOARDING_STATES,
  PLATFORMS,
} from '../dto/onboarding.dto.js';
import type {
  AttemptSnapshot,
  BindingSnapshot,
  Transition,
} from '../services/onboarding-state.policy.js';

export type IntentActor = Pick<AuditEvent['actor'], 'issuer' | 'subject' | 'display'>;

export interface DurableIntent {
  kind: AttemptSnapshot['intent'];
  requestId: string;
  presetVersionId: string;
  configurationVersion: string;
}

export type LeasedAttempt = AttemptSnapshot & { leaseOwner: string; leaseExpiresAt: Date };

export interface OnboardingStore {
  readonly recordIntent: (
    serverId: string,
    actor: IntentActor,
    intent: DurableIntent,
    now: Date,
  ) => Promise<AttemptSnapshot>;
  readonly claimDue: (limit: number, owner: string, now: Date) => Promise<LeasedAttempt[]>;
  readonly heartbeat: (
    id: string,
    generation: number,
    version: number,
    owner: string,
    now: Date,
  ) => Promise<LeasedAttempt | null>;
  readonly beginCommand: (
    a: LeasedAttempt,
    command: AgentCommand,
    previous: CommandObservation | null,
    now: Date,
  ) => Promise<LeasedAttempt | null>;
  readonly commitTransition: (
    id: string,
    generation: number,
    version: number,
    transition: Transition,
  ) => Promise<'Applied' | 'Fenced'>;
}

export const INTENT_KINDS = [
  'bootstrap',
  'retry-config',
  'regenerate-unused',
  'decommission',
] as const;

export const toJson = (value: unknown): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

export function narrowChoice<T extends string>(value: string, choices: readonly T[]): T {
  const found = choices.find((item) => item === value);
  if (!found) throw new ApiError('dependency_unavailable');
  return found;
}

export function toBindingSnapshot(row: ManagedNodeBinding): BindingSnapshot {
  return {
    id: row.id,
    serverId: row.server_id,
    enrollmentId: row.enrollment_id,
    generation: row.generation,
    accountId: row.account_id,
    region: row.region,
    nodeId: row.managed_node_id,
    activationId: row.activation_id,
    platform: narrowChoice(row.platform, PLATFORMS),
    presetHash: row.desired_preset_hash,
    state: narrowChoice(row.state, BINDING_STATES),
    monitoringHealth: narrowChoice(row.monitoring_health, MONITORING_HEALTH),
    lastObservedSampleAt: row.last_observed_sample_at,
    lastSuccessfulQueryAt: row.last_successful_query_at,
  };
}

export async function capacityLock(tx: Tx): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(741703, 3)::text`;
}

export async function loadSnapshot(
  tx: Tx,
  a: OnboardingAttempt,
  disposition: AttemptSnapshot['disposition'] = 'Existing',
): Promise<AttemptSnapshot> {
  const [server, last] = await Promise.all([
    tx.server.findUniqueOrThrow({
      where: { id: a.server_id },
      select: {
        os: true,
        onboarding_generation: true,
        managed_node_bindings: { where: { state: { not: 'Retired' } }, take: 1 },
      },
    }),
    tx.onboardingAttempt.findFirst({
      where: {
        server_id: a.server_id,
        enrollment_id: a.enrollment_id,
        generation: { lt: a.generation },
        command_intent: { not: Prisma.DbNull },
      },
      orderBy: { generation: 'desc' },
    }),
  ]);
  const binding = server.managed_node_bindings[0] ?? null;

  return {
    id: a.id,
    serverId: a.server_id,
    enrollmentId: a.enrollment_id,
    generation: a.generation,
    currentGeneration: server.onboarding_generation,
    intent: narrowChoice(a.intent, INTENT_KINDS),
    platform: narrowChoice(server.os, PLATFORMS),
    state: narrowChoice(a.state, ONBOARDING_STATES),
    stage: narrowChoice(a.stage, ONBOARDING_STAGES),
    presetVersionId: a.desired_preset_version_id,
    presetHash: a.desired_preset_hash,
    configurationVersion: a.configuration_version,
    activationId: a.activation_id,
    activationExpiresAt: a.activation_expires_at,
    registeredAt: a.registered_at,
    configStartedAt: a.config_started_at,
    configAppliedAt: a.config_applied_at,
    registrationDeadline: a.registration_deadline,
    configurationDeadline: a.configuration_deadline,
    verificationDeadline: a.verification_deadline,
    errorCode: a.error_code === null ? null : narrowChoice(a.error_code, ONBOARDING_ERROR_CODES),
    retryCount: a.retry_count,
    retryCursor: a.retry_cursor,
    nextRunAt: a.next_run_at,
    createdAt: a.created_at,
    leaseOwner: a.lease_owner,
    leaseVersion: a.lease_version,
    leaseExpiresAt: a.lease_expires_at,
    binding: binding ? toBindingSnapshot(binding) : null,
    command: a.command_intent as unknown as AgentCommand | null,
    observation: a.command_observation as unknown as CommandObservation | null,
    previousCommand: last
      ? {
          command: last.command_intent as unknown as AgentCommand,
          observation: last.command_observation as unknown as CommandObservation | null,
        }
      : null,
    agent: a.agent_metadata ? (a.agent_metadata as unknown as AgentMetadata) : emptyAgent(),
    disposition,
  };
}

export async function lockFencedAttempt(
  tx: Tx,
  id: string,
  generation: number,
  version: number,
  owner: string | null,
  now: Date,
): Promise<OnboardingAttempt | null> {
  const initial = await tx.onboardingAttempt.findUnique({
    where: { id },
    select: { server_id: true },
  });
  if (!initial) return null;
  await lockServer(tx, initial.server_id);
  const [attempt, clock] = await Promise.all([
    tx.onboardingAttempt.findUniqueOrThrow({
      where: { id },
      include: { server: { select: { archived_at: true, onboarding_generation: true } } },
    }),
    databaseNow(tx),
  ]);

  if (
    attempt.server.archived_at ||
    attempt.stage === 'Retired' ||
    attempt.server.onboarding_generation !== generation ||
    attempt.generation !== generation ||
    attempt.lease_version !== version ||
    !owner ||
    attempt.lease_owner !== owner ||
    !attempt.lease_expires_at ||
    +attempt.lease_expires_at <= Math.max(+clock, +now)
  ) {
    return null;
  }
  return attempt;
}

export async function findRequestReceipt(tx: Tx, actor: IntentActor, requestId: string) {
  return tx.onboardingRequestReceipt.findUnique({
    where: {
      actor_issuer_actor_subject_request_id: {
        actor_issuer: actor.issuer,
        actor_subject: actor.subject,
        request_id: requestId,
      },
    },
    select: { attempt_id: true, intent: true },
  });
}

export async function createRequestReceipt(
  tx: Tx,
  actor: IntentActor,
  requestId: string,
  attemptId: string,
  intent: string,
): Promise<void> {
  await tx.onboardingRequestReceipt.create({
    data: {
      actor_issuer: actor.issuer,
      actor_subject: actor.subject,
      request_id: requestId,
      attempt_id: attemptId,
      intent,
    },
  });
}

export async function appendOnboardingAudit(
  audit: AuditService,
  tx: Tx,
  a: OnboardingAttempt,
  operation:
    | 'onboarding_intent'
    | 'onboarding_transition'
    | 'decommission_intent'
    | 'decommission_transition',
  actor?: IntentActor,
  requestId = a.request_id,
): Promise<void> {
  await audit.append(tx, {
    actor: actor
      ? { kind: 'user', ...actor }
      : { kind: 'service', issuer: 'infrapulse', subject: 'onboarding-reconciler' },
    operation,
    target: { type: 'onboarding', id: a.id },
    outcome:
      a.state === 'Failed' || a.state === 'Expired' || a.stage === 'CleanupRequired'
        ? 'failed'
        : 'success',
    request_id: requestId,
    delta: {
      server_id: a.server_id,
      attempt_id: a.id,
      enrollment_id: a.enrollment_id,
      generation: a.generation,
      state: a.state,
      stage: a.stage,
      error_code: a.error_code,
    },
  });
}
