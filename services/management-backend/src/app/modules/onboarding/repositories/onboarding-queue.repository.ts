import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../../generated/prisma/client.js';
import {
  terminalCommand,
  type AgentCommand,
  type CommandObservation,
} from '../../../../integrations/aws/aws.port.js';
import { ApiError } from '../../../common/errors.js';
import { isUuid } from '../../../common/pagination.js';
import { PrismaService, databaseNow } from '../../../prisma/prisma.service.js';
import { AuditService } from '../../audit/services/audit.service.js';
import { ONBOARDING_STAGES, ONBOARDING_STATES } from '../dto/onboarding.dto.js';
import {
  appendOnboardingAudit,
  capacityLock,
  loadSnapshot,
  lockFencedAttempt,
  toJson,
  type LeasedAttempt,
} from '../mappers/onboarding-snapshot.mapper.js';
import { validTime } from '../services/metric-verifier.service.js';
import { verifiedEvidence, type Transition } from '../services/onboarding-state.policy.js';

@Injectable()
export class OnboardingQueueRepository {
  constructor(
    private readonly db: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async claimDue(limit: number, owner: string, now: Date): Promise<LeasedAttempt[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 2 || !isUuid(owner) || !validTime(now)) {
      throw new ApiError('invalid_request');
    }
    return this.db.withTransaction(async (tx) => {
      await capacityLock(tx);
      const clock = await databaseNow(tx);
      const activeLeases = await tx.onboardingAttempt.count({
        where: { lease_expires_at: { gt: clock } },
      });
      const slots = Math.min(limit, Math.max(0, 2 - activeLeases));
      if (!slots) return [];

      // Atomic row-level lock with SKIP LOCKED is not natively expressible in Prisma ORM.
      const due = await tx.$queryRaw<{ id: string }[]>`
        SELECT a.id
        FROM onboarding_attempts a
        JOIN servers s
          ON s.id = a.server_id AND s.onboarding_generation = a.generation
        WHERE s.archived_at IS NULL
          AND a.stage NOT IN ('Retired', 'Failed', 'Expired', 'CleanupRequired')
          AND a.next_run_at <= ${clock}
          AND (a.lease_expires_at IS NULL OR a.lease_expires_at <= ${clock})
        ORDER BY a.next_run_at, a.id
        FOR UPDATE OF s, a SKIP LOCKED
        LIMIT ${slots}
      `;

      const result: LeasedAttempt[] = [];
      for (const row of due) {
        const updated = await tx.onboardingAttempt.update({
          where: { id: row.id },
          data: {
            lease_owner: owner,
            lease_expires_at: new Date(+clock + 120_000),
            lease_version: { increment: 1 },
            updated_at: clock,
          },
        });
        result.push((await loadSnapshot(tx, updated)) as LeasedAttempt);
      }
      return result;
    });
  }

  async heartbeat(
    id: string,
    generation: number,
    version: number,
    owner: string,
    now: Date,
  ): Promise<LeasedAttempt | null> {
    return this.db.withTransaction(async (tx) => {
      const attempt = await lockFencedAttempt(tx, id, generation, version, owner, now);
      if (!attempt) return null;
      const clock = await databaseNow(tx);
      const changed = await tx.onboardingAttempt.update({
        where: { id },
        data: {
          lease_expires_at: new Date(+clock + 120_000),
          lease_version: { increment: 1 },
          updated_at: clock,
        },
      });
      return (await loadSnapshot(tx, changed)) as LeasedAttempt;
    });
  }

  async beginCommand(
    a: LeasedAttempt,
    command: AgentCommand,
    previous: CommandObservation | null,
    now: Date,
  ): Promise<LeasedAttempt | null> {
    return this.db.withTransaction(async (tx) => {
      const row = await lockFencedAttempt(tx, a.id, a.generation, a.leaseVersion, a.leaseOwner, now);
      if (!row || row.command_intent) return null;

      const snap = await loadSnapshot(tx, row);
      const b = snap.binding;
      const i = command.identity;
      const last = snap.previousCommand;

      if (
        !b ||
        i.serverId !== row.server_id ||
        i.enrollmentId !== row.enrollment_id ||
        i.nodeId !== b.nodeId ||
        i.platform !== b.platform ||
        i.configurationVersion !== row.configuration_version ||
        !isUuid(i.operationId) ||
        i.operationId === row.enrollment_id ||
        (row.intent === 'decommission'
          ? command.kind !== 'Cleanup'
          : command.kind !== 'Configure' || row.state !== 'Registered') ||
        (last
          ? !terminalCommand(previous) ||
            (last.observation?.commandId !== null &&
              last.observation?.commandId !== undefined &&
              previous!.commandId !== last.observation.commandId) ||
            command.previousOperationId !== last.command.identity.operationId
          : command.previousOperationId !== null)
      ) {
        throw new ApiError('conflict');
      }

      const clock = await databaseNow(tx);
      const changed = await tx.onboardingAttempt.update({
        where: { id: row.id },
        data: {
          command_intent: toJson(command),
          ...(command.kind === 'Configure' ? { state: 'Configuring' } : {}),
          lease_expires_at: new Date(+clock + 120_000),
          lease_version: { increment: 1 },
          updated_at: clock,
        },
      });
      if (command.kind === 'Configure') {
        await tx.server.update({
          where: { id: changed.server_id },
          data: { onboarding_state: changed.state, updated_at: clock },
        });
      }
      await appendOnboardingAudit(
        this.audit,
        tx,
        changed,
        row.intent === 'decommission' ? 'decommission_transition' : 'onboarding_transition',
      );
      return (await loadSnapshot(tx, changed)) as LeasedAttempt;
    });
  }

  async commitTransition(
    id: string,
    generation: number,
    version: number,
    t: Transition,
  ): Promise<'Applied' | 'Fenced'> {
    if (t.kind === 'Ignored') return 'Fenced';
    if (
      !isUuid(id) ||
      !validTime(t.at) ||
      t.stage === 'Retired' ||
      t.stage === 'AwaitingBootstrap' ||
      !ONBOARDING_STATES.includes(t.state) ||
      !ONBOARDING_STAGES.includes(t.stage)
    ) {
      throw new ApiError('invalid_request');
    }

    return this.db.withTransaction(async (tx) => {
      const a = await lockFencedAttempt(tx, id, generation, version, t.owner, t.at);
      if (!a || a.enrollment_id !== t.enrollmentId) return 'Fenced';
      if (a.intent === 'decommission') throw new ApiError('conflict');

      const p = t.patch;
      if (
        a.state === 'Verifying' &&
        t.state === 'Success' &&
        (!p.verifiedObservation || t.monitoring?.health !== 'Fresh')
      ) {
        throw new ApiError('invalid_request');
      }

      const clock = await databaseNow(tx);
      let verifiedObservation: Prisma.InputJsonValue | undefined;
      if (p.verifiedObservation) {
        if (!verifiedEvidence(await loadSnapshot(tx, a), p.verifiedObservation, clock, true)) {
          throw new ApiError('invalid_request');
        }
        const nextVerified = {
          identity: p.verifiedObservation.identity,
          commandId: p.verifiedObservation.commandId,
          finishedAt: p.verifiedObservation.finishedAt,
          resources: p.verifiedObservation.resources,
        };
        if (
          a.verified_observation !== null &&
          JSON.stringify(a.verified_observation) !== JSON.stringify(nextVerified)
        ) {
          throw new ApiError('conflict');
        }
        verifiedObservation = toJson(nextVerified);
      }

      const changed = await tx.onboardingAttempt.update({
        where: { id },
        data: {
          state: t.state,
          stage: t.stage,
          error_code: t.errorCode,
          next_run_at: t.nextRunAt,
          lease_owner: null,
          lease_expires_at: null,
          lease_version: { increment: 1 },
          updated_at: clock,
          ...(verifiedObservation !== undefined ? { verified_observation: verifiedObservation } : {}),
          ...(p.activationId !== undefined ? { activation_id: p.activationId } : {}),
          ...(p.activationExpiresAt !== undefined ? { activation_expires_at: p.activationExpiresAt } : {}),
          ...(p.registeredAt !== undefined ? { registered_at: p.registeredAt } : {}),
          ...(p.configurationDeadline !== undefined
            ? { configuration_deadline: p.configurationDeadline }
            : {}),
          ...(p.configStartedAt !== undefined ? { config_started_at: p.configStartedAt } : {}),
          ...(p.configAppliedAt !== undefined ? { config_applied_at: p.configAppliedAt } : {}),
          ...(p.verificationDeadline !== undefined
            ? { verification_deadline: p.verificationDeadline }
            : {}),
          ...(p.retryCount !== undefined ? { retry_count: p.retryCount } : {}),
          ...(p.retryCursor !== undefined ? { retry_cursor: p.retryCursor } : {}),
          ...(p.observation !== undefined ? { command_observation: toJson(p.observation) } : {}),
          ...(p.agent !== undefined ? { agent_metadata: toJson(p.agent) } : {}),
        },
      });
      if (changed.state !== a.state) {
        await tx.server.update({
          where: { id: changed.server_id },
          data: { onboarding_state: changed.state, updated_at: clock },
        });
      }

      if (t.binding) {
        const b = t.binding;
        if (
          b.serverId !== a.server_id ||
          b.enrollmentId !== a.enrollment_id ||
          b.generation !== generation ||
          b.presetHash !== a.desired_preset_hash ||
          b.state !== 'Active'
        ) {
          throw new ApiError('conflict');
        }
        await tx.managedNodeBinding.create({
          data: {
            id: randomUUID(),
            server_id: a.server_id,
            enrollment_id: a.enrollment_id,
            generation,
            account_id: b.accountId,
            region: b.region,
            managed_node_id: b.nodeId,
            activation_id: b.activationId,
            platform: b.platform,
            desired_preset_version_id: a.desired_preset_version_id,
            desired_preset_hash: a.desired_preset_hash,
            state: 'Active',
            alert_receipt: { create: {} },
          },
        });
      }

      if (t.monitoring) {
        const { count } = await tx.managedNodeBinding.updateMany({
          where: { server_id: a.server_id, enrollment_id: a.enrollment_id, generation, state: 'Active' },
          data: {
            monitoring_health: t.monitoring.health,
            last_observed_sample_at: t.monitoring.lastObservedSampleAt,
            last_successful_query_at: t.monitoring.lastSuccessfulQueryAt,
          },
        });
        if (count !== 1) throw new ApiError('conflict');
      }

      await appendOnboardingAudit(this.audit, tx, changed, 'onboarding_transition');
      return 'Applied';
    });
  }
}
