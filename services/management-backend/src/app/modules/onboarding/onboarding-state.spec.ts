import { describe, expect, it, vi } from 'vitest';
import { emptyAgent, type CommandObservation } from '../../../integrations/aws/aws.port.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import type { AuditService } from '../audit/services/audit.service.js';
import { DecommissionRepository } from './repositories/decommission.repository.js';
import { OnboardingQueueRepository } from './repositories/onboarding-queue.repository.js';
import {
  decide,
  type AttemptSnapshot,
  type VerifiedMetricEvidence,
} from './services/onboarding-state.policy.js';

const SERVER_ID = '11111111-1111-4111-8111-111111111111';
const ATTEMPT_ID = '22222222-2222-4222-8222-222222222222';
const ENROLLMENT_ID = '33333333-3333-4333-8333-333333333333';
const ACTIVATION_ID = '44444444-4444-4444-8444-444444444444';
const OPERATION_ID = '55555555-5555-4555-8555-555555555555';
const COMMAND_ID = '66666666-6666-4666-8666-666666666666';
const HASH = 'a'.repeat(64);
const NODE_ID = 'mi-0123456789abcdef0';
const BASE_TIME = new Date('2026-12-10T10:00:00.000Z');

function makeAttempt(overrides: Partial<AttemptSnapshot> = {}): AttemptSnapshot {
  return {
    id: ATTEMPT_ID,
    serverId: SERVER_ID,
    enrollmentId: ENROLLMENT_ID,
    generation: 1,
    currentGeneration: 1,
    intent: 'bootstrap',
    platform: 'linux',
    state: 'Pending',
    stage: 'CreatingActivation',
    presetHash: HASH,
    configurationVersion: HASH,
    activationId: null,
    activationExpiresAt: null,
    registeredAt: null,
    configStartedAt: null,
    configAppliedAt: null,
    registrationDeadline: new Date(+BASE_TIME + 3_600_000),
    configurationDeadline: null,
    verificationDeadline: null,
    errorCode: null,
    retryCount: 0,
    retryCursor: null,
    nextRunAt: BASE_TIME,
    createdAt: BASE_TIME,
    leaseOwner: '88888888-8888-4888-8888-888888888888',
    leaseVersion: 1,
    leaseExpiresAt: new Date(+BASE_TIME + 120_000),
    binding: null,
    command: null,
    observation: null,
    previousCommand: null,
    agent: emptyAgent(),
    disposition: 'Created',
    ...overrides,
  };
}

describe('Onboarding state machine & queue repository', () => {
  it('transitions Pending -> AwaitingRegistration -> Registered -> Verifying -> Success', () => {
    const expiresAt = new Date(+BASE_TIME + 3_600_000);
    const t1 = decide(
      makeAttempt(),
      {
        kind: 'ActivationFound',
        generation: 1,
        enrollmentId: ENROLLMENT_ID,
        activationId: ACTIVATION_ID,
        expiresAt,
      },
      new Date(+BASE_TIME + 10_000),
    );
    expect(t1.kind).toBe('Apply');
    if (t1.kind !== 'Apply') return;
    expect(t1.stage).toBe('AwaitingRegistration');
    expect(t1.patch.activationId).toBe(ACTIVATION_ID);

    const t2 = decide(
      makeAttempt({ stage: 'AwaitingRegistration', activationId: ACTIVATION_ID }),
      {
        kind: 'Registered',
        generation: 1,
        enrollmentId: ENROLLMENT_ID,
        nodeId: NODE_ID,
        activationId: ACTIVATION_ID,
        platform: 'linux',
        accountId: '123456789012',
        region: 'ap-southeast-1',
        agent: emptyAgent(),
      },
      new Date(+BASE_TIME + 20_000),
    );
    expect(t2.kind).toBe('Apply');
    if (t2.kind !== 'Apply') return;
    expect(t2.state).toBe('Registered');
    expect(t2.binding?.nodeId).toBe(NODE_ID);
    expect(t2.binding?.state).toBe('Active');

    const finishedAt = new Date(+BASE_TIME + 60_000).toISOString();
    const command = {
      identity: {
        serverId: SERVER_ID,
        nodeId: NODE_ID,
        enrollmentId: ENROLLMENT_ID,
        operationId: OPERATION_ID,
        platform: 'linux' as const,
        configurationVersion: HASH,
      },
      kind: 'Configure' as const,
      document: { name: 'InfraPulse-lab-Configure', version: '1' },
      preset: { name: '/infrapulse/lab/presets/linux', version: '1' },
      previousOperationId: null,
    };
    const observation: CommandObservation = {
      commandId: COMMAND_ID,
      status: 'Success',
      requestedAt: new Date(+BASE_TIME + 30_000).toISOString(),
      startedAt: new Date(+BASE_TIME + 35_000).toISOString(),
      finishedAt,
      step: 'configure',
      errorCode: null,
      cloudWatchVersion: '1.5.0',
      serviceState: 'running',
      resources: [],
    };
    const binding = {
      id: '99999999-9999-4999-8999-999999999999',
      serverId: SERVER_ID,
      enrollmentId: ENROLLMENT_ID,
      generation: 1,
      accountId: '123456789012',
      region: 'ap-southeast-1',
      nodeId: NODE_ID,
      activationId: ACTIVATION_ID,
      platform: 'linux' as const,
      presetHash: HASH,
      state: 'Active' as const,
      monitoringHealth: 'Unknown' as const,
      lastObservedSampleAt: null,
      lastSuccessfulQueryAt: null,
    };

    const t3 = decide(
      makeAttempt({ state: 'Configuring', stage: 'ApplyingConfig', binding, command }),
      { kind: 'CommandObserved', generation: 1, enrollmentId: ENROLLMENT_ID, observation, agent: null },
      new Date(+BASE_TIME + 65_000),
    );
    expect(t3.kind).toBe('Apply');
    if (t3.kind !== 'Apply') return;
    expect(t3.state).toBe('Verifying');
    expect(t3.stage).toBe('VerifyingMetrics');

    const verifyNow = new Date(+BASE_TIME + 180_000);
    const evidence: VerifiedMetricEvidence = {
      identity: command.identity,
      commandId: COMMAND_ID,
      finishedAt,
      queriedAt: verifyNow,
      resources: [],
      groups: {
        cpu: [new Date(+BASE_TIME + 90_000), new Date(+BASE_TIME + 150_000)],
        memory: [new Date(+BASE_TIME + 90_000), new Date(+BASE_TIME + 150_000)],
        disk: [new Date(+BASE_TIME + 150_000)],
        network: [new Date(+BASE_TIME + 150_000)],
      },
    };
    const t4 = decide(
      makeAttempt({
        state: 'Verifying',
        stage: 'VerifyingMetrics',
        binding,
        command,
        observation,
        configAppliedAt: new Date(finishedAt),
        verificationDeadline: new Date(+BASE_TIME + 960_000),
      }),
      { kind: 'Verified', generation: 1, enrollmentId: ENROLLMENT_ID, evidence },
      verifyNow,
    );
    expect(t4.kind).toBe('Apply');
    if (t4.kind !== 'Apply') return;
    expect(t4.state).toBe('Success');
    expect(t4.stage).toBe('Complete');
    expect(t4.monitoring?.health).toBe('Fresh');
  });

  it('ignores stale generation receipts and expires past-deadline attempts', () => {
    expect(
      decide(
        makeAttempt({ generation: 2, currentGeneration: 2 }),
        { kind: 'Poll', generation: 1, enrollmentId: ENROLLMENT_ID },
        BASE_TIME,
      ),
    ).toEqual({ kind: 'Ignored' });

    const expired = decide(
      makeAttempt(),
      { kind: 'Poll', generation: 1, enrollmentId: ENROLLMENT_ID },
      new Date(+BASE_TIME + 3_600_001),
    );
    expect(expired.kind).toBe('Apply');
    if (expired.kind !== 'Apply') return;
    expect(expired.state).toBe('Expired');
    expect(expired.errorCode).toBe('activation_expired');
  });

  it('returns Fenced from commitTransition when receipt is Ignored', async () => {
    const withTransaction = vi.fn();
    const repo = new OnboardingQueueRepository(
      { withTransaction } as unknown as PrismaService,
      { append: vi.fn() } as unknown as AuditService,
    );
    const result = await repo.commitTransition(ATTEMPT_ID, 1, 1, { kind: 'Ignored' });
    expect(result).toBe('Fenced');
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it('reads decommission phase directly from onboarding_attempts without separate protocol table', async () => {
    const deadline = new Date(+BASE_TIME + 1_800_000);
    const attemptRow = {
      id: ATTEMPT_ID,
      server_id: SERVER_ID,
      enrollment_id: ENROLLMENT_ID,
      generation: 2,
      intent: 'decommission',
      stage: 'Decommissioning',
      lease_owner: '88888888-8888-4888-8888-888888888888',
      lease_version: 1,
      lease_expires_at: new Date(+BASE_TIME + 120_000),
      decommission_phase: 'ReadyDeregister',
      decommission_deadline: deadline,
      node_deregistered_at: null,
      server: { archived_at: null, onboarding_generation: 2 },
    };
    const tx = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ id: SERVER_ID }])
        .mockResolvedValueOnce([{ now: BASE_TIME }]),
      onboardingAttempt: {
        findUnique: vi.fn().mockResolvedValue({ server_id: SERVER_ID }),
        findUniqueOrThrow: vi.fn().mockResolvedValue(attemptRow),
      },
    };
    const repo = new DecommissionRepository(
      {
        withTransaction: async <T>(work: (client: unknown) => Promise<T>) => work(tx),
      } as unknown as PrismaService,
      { append: vi.fn() } as unknown as AuditService,
    );

    const state = await repo.cleanupState(
      {
        ...makeAttempt({
          generation: 2,
          currentGeneration: 2,
          intent: 'decommission',
          stage: 'Decommissioning',
        }),
        leaseOwner: '88888888-8888-4888-8888-888888888888',
        leaseExpiresAt: new Date(+BASE_TIME + 120_000),
      },
      BASE_TIME,
    );
    expect(state).toEqual({
      phase: 'ReadyDeregister',
      deadline,
      deregisteredAt: null,
    });
  });
});
