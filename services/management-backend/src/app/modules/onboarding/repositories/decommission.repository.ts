import { Injectable } from '@nestjs/common';
import type { CommandObservation } from '../../../../integrations/aws/aws.port.js';
import { ApiError } from '../../../common/errors.js';
import { PrismaService, databaseNow } from '../../../prisma/prisma.service.js';
import { AuditService } from '../../audit/services/audit.service.js';
import {
  appendOnboardingAudit,
  loadSnapshot,
  lockFencedAttempt,
  toJson,
  type LeasedAttempt,
} from '../mappers/onboarding-snapshot.mapper.js';
import type { CleanupState } from '../services/decommission.service.js';

@Injectable()
export class DecommissionRepository {
  constructor(
    private readonly db: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async cleanupState(a: LeasedAttempt, now: Date): Promise<CleanupState | null> {
    return this.db.withTransaction(async (tx) => {
      const row = await lockFencedAttempt(tx, a.id, a.generation, a.leaseVersion, a.leaseOwner, now);
      if (
        !row ||
        row.intent !== 'decommission' ||
        !row.decommission_phase ||
        !row.decommission_deadline
      ) {
        return null;
      }
      return {
        phase: row.decommission_phase as CleanupState['phase'],
        deadline: row.decommission_deadline,
        deregisteredAt: row.node_deregistered_at,
      };
    });
  }

  async cleanupCheckpoint(
    a: LeasedAttempt,
    phase: CleanupState['phase'],
    now: Date,
    observation?: CommandObservation,
  ): Promise<'Applied' | 'Fenced'> {
    return this.db.withTransaction(async (tx) => {
      const row = await lockFencedAttempt(tx, a.id, a.generation, a.leaseVersion, a.leaseOwner, now);
      if (!row || row.intent !== 'decommission') return 'Fenced';

      const clock = await databaseNow(tx);
      if (!row.decommission_deadline || +row.decommission_deadline <= +clock) {
        phase = 'Paused';
      }

      const old = row.decommission_phase;
      if (
        phase === 'ReadyDeregister' &&
        (!observation ||
          observation.status !== 'Success' ||
          observation.serviceState !== 'stopped' ||
          observation.errorCode !== null ||
          !observation.finishedAt ||
          !row.command_intent)
      ) {
        throw new ApiError('conflict');
      }
      if (phase === 'DeregisterUncertain' && old !== 'ReadyDeregister') {
        throw new ApiError('conflict');
      }
      if (phase === 'Complete' && old !== 'DeregisterUncertain') {
        throw new ApiError('conflict');
      }

      const changed = await tx.onboardingAttempt.update({
        where: { id: row.id },
        data: {
          decommission_phase: phase,
          ...(phase === 'Complete' ? { node_deregistered_at: clock } : {}),
          stage: phase === 'Paused' ? 'CleanupRequired' : 'Decommissioning',
          error_code: phase === 'Paused' ? 'cleanup_required' : null,
          ...(observation ? { command_observation: toJson(observation) } : {}),
          next_run_at: phase === 'Paused' ? null : new Date(+clock + 30_000),
          lease_owner: null,
          lease_expires_at: null,
          lease_version: { increment: 1 },
          updated_at: clock,
        },
      });
      await tx.managedNodeBinding.updateMany({
        where: { server_id: row.server_id, generation: row.generation, state: { not: 'Retired' } },
        data: {
          state: phase === 'Paused' ? 'CleanupRequired' : 'Decommissioning',
          monitoring_health: 'Unknown',
          updated_at: clock,
        },
      });
      await appendOnboardingAudit(this.audit, tx, changed, 'decommission_transition');
      return 'Applied';
    });
  }

  async beginDeregister(a: LeasedAttempt, now: Date): Promise<LeasedAttempt | null> {
    return this.db.withTransaction(async (tx) => {
      const row = await lockFencedAttempt(tx, a.id, a.generation, a.leaseVersion, a.leaseOwner, now);
      if (!row || row.intent !== 'decommission') return null;

      const clock = await databaseNow(tx);
      const obs = row.command_observation as unknown as CommandObservation | null;
      if (
        row.decommission_phase !== 'ReadyDeregister' ||
        !row.decommission_deadline ||
        +row.decommission_deadline <= +clock ||
        obs?.status !== 'Success' ||
        obs.serviceState !== 'stopped'
      ) {
        return null;
      }

      const changed = await tx.onboardingAttempt.update({
        where: { id: row.id },
        data: {
          decommission_phase: 'DeregisterUncertain',
          lease_expires_at: new Date(+clock + 120_000),
          lease_version: { increment: 1 },
          updated_at: clock,
        },
      });
      return (await loadSnapshot(tx, changed)) as LeasedAttempt;
    });
  }

  async finalizeDecommission(a: LeasedAttempt, now: Date): Promise<'Applied' | 'Fenced'> {
    return this.db.withTransaction(async (tx) => {
      const row = await lockFencedAttempt(tx, a.id, a.generation, a.leaseVersion, a.leaseOwner, now);
      if (!row || row.intent !== 'decommission') return 'Fenced';

      const clock = await databaseNow(tx);
      const obs = row.command_observation as unknown as CommandObservation | null;
      if (
        row.decommission_phase !== 'Complete' ||
        !row.node_deregistered_at ||
        obs?.status !== 'Success' ||
        obs.serviceState !== 'stopped'
      ) {
        throw new ApiError('conflict');
      }

      const { count } = await tx.managedNodeBinding.updateMany({
        where: {
          server_id: row.server_id,
          enrollment_id: row.enrollment_id,
          generation: row.generation,
          state: { in: ['Decommissioning', 'CleanupRequired'] },
        },
        data: {
          state: 'Retired',
          retired_at: clock,
          monitoring_health: 'Unknown',
          updated_at: clock,
        },
      });
      if (count !== 1) throw new ApiError('conflict');

      const changed = await tx.onboardingAttempt.update({
        where: { id: row.id },
        data: {
          stage: 'Retired',
          error_code: null,
          next_run_at: null,
          lease_owner: null,
          lease_expires_at: null,
          lease_version: { increment: 1 },
          updated_at: clock,
        },
      });
      await appendOnboardingAudit(this.audit, tx, changed, 'decommission_transition');
      return 'Applied';
    });
  }
}
