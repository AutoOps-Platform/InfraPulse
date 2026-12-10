import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { OnboardingAttempt } from '../../../../generated/prisma/client.js';
import type { CommandObservation } from '../../../../integrations/aws/aws.port.js';
import { ApiError } from '../../../common/errors.js';
import { PrismaService, databaseNow, type Tx } from '../../../prisma/prisma.service.js';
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

  private async isAlertRemovalSynced(tx: Tx, a: OnboardingAttempt, clock: Date): Promise<boolean> {
    const binding = await tx.managedNodeBinding.findFirst({
      where: {
        server_id: a.server_id,
        generation: a.generation,
        enrollment_id: a.enrollment_id,
        state: { not: 'Retired' },
      },
      include: { alert_receipt: true },
    });
    const receipt = binding?.alert_receipt;
    if (!binding || !receipt) return false;

    const expected = createHash('sha256')
      .update(
        JSON.stringify({
          schemaVersion: 1,
          action: 'remove',
          bindingId: binding.id,
          serverId: a.server_id,
          enrollmentId: a.enrollment_id,
          nodeId: binding.managed_node_id,
          generation: a.generation,
        }),
      )
      .digest('hex');

    return (
      receipt.generation === a.generation &&
      receipt.state === 'Synced' &&
      receipt.desired_hash === expected &&
      !receipt.owned_uids.length &&
      !receipt.intent_uids.length &&
      !receipt.reconciliation_uids.length &&
      !!receipt.synced_at &&
      +receipt.synced_at >= +a.created_at &&
      +receipt.synced_at <= +clock
    );
  }

  async cleanupState(a: LeasedAttempt, now: Date): Promise<CleanupState | null> {
    return this.db.withTransaction(async (tx) => {
      const row = await lockFencedAttempt(tx, a.id, a.generation, a.leaseVersion, a.leaseOwner, now);
      if (!row || row.intent !== 'decommission') return null;
      const protocol = await tx.decommissionProtocol.findUnique({ where: { attempt_id: a.id } });
      return protocol?.simple_phase
        ? {
            phase: protocol.simple_phase as CleanupState['phase'],
            deadline: protocol.deadline,
            deregisteredAt: protocol.node_deregistered_at,
          }
        : null;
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

      const [protocol, clock] = await Promise.all([
        tx.decommissionProtocol.findUniqueOrThrow({ where: { attempt_id: row.id } }),
        databaseNow(tx),
      ]);
      if (+protocol.deadline <= +clock) phase = 'Paused';

      const old = protocol.simple_phase;
      if (
        phase === 'AwaitAlerts' &&
        (!observation ||
          observation.status !== 'Success' ||
          observation.serviceState !== 'stopped' ||
          observation.errorCode !== null ||
          !observation.finishedAt ||
          !row.command_intent)
      ) {
        throw new ApiError('conflict');
      }
      if (
        phase === 'DeregisterUncertain' &&
        (old !== 'AwaitAlerts' || !(await this.isAlertRemovalSynced(tx, row, clock)))
      ) {
        phase = 'AwaitAlerts';
      }
      if (
        phase === 'Complete' &&
        (old !== 'DeregisterUncertain' || !(await this.isAlertRemovalSynced(tx, row, clock)))
      ) {
        throw new ApiError('conflict');
      }

      await tx.decommissionProtocol.update({
        where: { attempt_id: row.id },
        data: {
          simple_phase: phase,
          ...(phase === 'Complete' ? { node_deregistered_at: clock } : {}),
        },
      });
      const changed = await tx.onboardingAttempt.update({
        where: { id: row.id },
        data: {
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

      const [protocol, clock] = await Promise.all([
        tx.decommissionProtocol.findUniqueOrThrow({ where: { attempt_id: row.id } }),
        databaseNow(tx),
      ]);
      const obs = row.command_observation as unknown as CommandObservation | null;
      if (
        protocol.simple_phase !== 'AwaitAlerts' ||
        +protocol.deadline <= +clock ||
        obs?.status !== 'Success' ||
        obs.serviceState !== 'stopped' ||
        !(await this.isAlertRemovalSynced(tx, row, clock))
      ) {
        return null;
      }

      await tx.decommissionProtocol.update({
        where: { attempt_id: row.id },
        data: { simple_phase: 'DeregisterUncertain' },
      });
      const changed = await tx.onboardingAttempt.update({
        where: { id: row.id },
        data: {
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

      const [protocol, clock] = await Promise.all([
        tx.decommissionProtocol.findUniqueOrThrow({ where: { attempt_id: row.id } }),
        databaseNow(tx),
      ]);
      const obs = row.command_observation as unknown as CommandObservation | null;
      if (
        protocol.simple_phase !== 'Complete' ||
        !protocol.node_deregistered_at ||
        obs?.status !== 'Success' ||
        obs.serviceState !== 'stopped' ||
        !(await this.isAlertRemovalSynced(tx, row, clock))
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
