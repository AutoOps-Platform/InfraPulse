import { randomUUID } from 'node:crypto';
import { Injectable, Optional } from '@nestjs/common';
import { Prisma } from '../../../../generated/prisma/client.js';
import { terminalCommand, type CommandObservation } from '../../../../integrations/aws/aws.port.js';
import { ApiError } from '../../../common/errors.js';
import { HASH_PATTERN, isSafeText, isUuid } from '../../../common/pagination.js';
import {
  PrismaService,
  databaseNow,
  lockServer,
  type Tx,
} from '../../../prisma/prisma.service.js';
import { AuditService } from '../../audit/services/audit.service.js';
import { PLATFORMS } from '../dto/onboarding.dto.js';
import {
  INTENT_KINDS,
  appendOnboardingAudit,
  capacityLock,
  createRequestReceipt,
  findRequestReceipt,
  loadSnapshot,
  lockFencedAttempt,
  narrowChoice,
  toJson,
  type DurableIntent,
  type IntentActor,
} from '../mappers/onboarding-snapshot.mapper.js';
import { validTime } from '../services/metric-verifier.service.js';
import {
  OnboardingRuntime,
  type AttemptSnapshot,
  type PresetMatcher,
} from '../services/onboarding-state.policy.js';

export type UnusedRegenerationOutcome =
  | { kind: 'DeletedUnused'; activationId: string; sourceAttemptId: string }
  | { kind: 'DeniedAbsent'; sourceAttemptId: string }
  | { kind: 'CleanupRequired' };

@Injectable()
export class OnboardingIntentRepository {
  private readonly presetMatches: PresetMatcher;

  constructor(
    private readonly db: PrismaService,
    private readonly audit: AuditService,
    @Optional() runtime?: OnboardingRuntime,
  ) {
    this.presetMatches = runtime?.presetMatches ?? (() => false);
  }

  private async countReservedSlots(tx: Tx): Promise<number> {
    const [row] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(DISTINCT server_id)::int AS n FROM (
        SELECT server_id FROM managed_node_bindings WHERE state <> 'Retired'
        UNION
        SELECT a.server_id FROM onboarding_attempts a
        JOIN servers s ON s.id = a.server_id AND s.onboarding_generation = a.generation
        WHERE a.stage <> 'Retired'
      ) reserved
    `;
    return row.n;
  }

  async recordIntent(
    serverId: string,
    actor: IntentActor,
    intent: DurableIntent,
    now: Date,
  ): Promise<AttemptSnapshot> {
    if (
      !isUuid(serverId) ||
      !intent ||
      !isUuid(intent.requestId) ||
      !isUuid(intent.presetVersionId) ||
      !HASH_PATTERN.test(intent.configurationVersion) ||
      !INTENT_KINDS.includes(intent.kind) ||
      !actor ||
      !isSafeText(actor.issuer, 128) ||
      !isSafeText(actor.subject, 128) ||
      (actor.display !== undefined && !isSafeText(actor.display, 128)) ||
      !validTime(now)
    ) {
      throw new ApiError('invalid_request');
    }

    return this.db.withTransaction(async (tx) => {
      await capacityLock(tx);
      await lockServer(tx, serverId);

      const [receipt, existing] = await Promise.all([
        findRequestReceipt(tx, actor, intent.requestId),
        tx.onboardingAttempt.findUnique({
          where: {
            actor_issuer_actor_subject_request_id: {
              actor_issuer: actor.issuer,
              actor_subject: actor.subject,
              request_id: intent.requestId,
            },
          },
        }),
      ]);
      if (receipt || existing) {
        const a =
          existing ??
          (await tx.onboardingAttempt.findUniqueOrThrow({ where: { id: receipt!.attempt_id } }));
        if (
          a.server_id !== serverId ||
          (receipt?.intent ?? a.intent) !== intent.kind ||
          a.desired_preset_version_id !== intent.presetVersionId ||
          a.configuration_version !== intent.configurationVersion
        ) {
          throw new ApiError('conflict');
        }
        return loadSnapshot(tx, a);
      }

      const [server, previous, node, clock] = await Promise.all([
        tx.server.findUniqueOrThrow({ where: { id: serverId } }),
        tx.onboardingAttempt.findFirst({
          where: { server_id: serverId },
          orderBy: { generation: 'desc' },
        }),
        tx.managedNodeBinding.findFirst({
          where: { server_id: serverId, state: { not: 'Retired' } },
        }),
        databaseNow(tx),
      ]);
      if (server.archived_at) throw new ApiError('conflict');
      if (previous?.lease_expires_at && +previous.lease_expires_at > +clock) {
        throw new ApiError('conflict');
      }

      if (intent.kind === 'decommission' && previous?.intent === 'decommission') {
        if (previous.stage === 'Retired') throw new ApiError('conflict');
        const a = await tx.onboardingAttempt.update({
          where: { id: previous.id },
          data: {
            stage: 'Decommissioning',
            error_code: null,
            next_run_at: clock,
            lease_owner: null,
            lease_expires_at: null,
            lease_version: { increment: 1 },
            updated_at: clock,
          },
        });
        await tx.decommissionProtocol.update({
          where: { attempt_id: a.id },
          data: { deadline: new Date(+clock + 1_800_000) },
        });
        await createRequestReceipt(tx, actor, intent.requestId, a.id, 'decommission');
        await appendOnboardingAudit(this.audit, tx, a, 'decommission_intent', actor, intent.requestId);
        return loadSnapshot(tx, a);
      }

      if (
        intent.kind === 'regenerate-unused' &&
        previous?.intent === 'regenerate-unused' &&
        previous.stage === 'CleanupRequired'
      ) {
        const [bindingCount, activeLeases] = await Promise.all([
          tx.managedNodeBinding.count({ where: { server_id: serverId } }),
          tx.onboardingAttempt.count({ where: { lease_expires_at: { gt: clock } } }),
        ]);
        if (
          node ||
          previous.actor_issuer !== actor.issuer ||
          previous.actor_subject !== actor.subject ||
          previous.activation_id ||
          previous.registered_at ||
          previous.command_intent ||
          previous.config_started_at ||
          previous.desired_preset_version_id !== intent.presetVersionId ||
          previous.configuration_version !== intent.configurationVersion ||
          bindingCount > 0 ||
          activeLeases >= 2
        ) {
          throw new ApiError('conflict');
        }
        const resumed = await tx.onboardingAttempt.update({
          where: { id: previous.id },
          data: {
            lease_owner: randomUUID(),
            lease_expires_at: new Date(+clock + 120_000),
            next_run_at: null,
            lease_version: { increment: 1 },
            updated_at: clock,
          },
        });
        await createRequestReceipt(tx, actor, intent.requestId, resumed.id, 'regenerate-unused');
        await appendOnboardingAudit(this.audit, tx, resumed, 'onboarding_intent', actor, intent.requestId);
        return loadSnapshot(tx, resumed, 'Created');
      }

      const prevObs = previous?.command_observation as unknown as CommandObservation | null;
      if (
        intent.kind === 'retry-config' &&
        (!node ||
          node.state !== 'Active' ||
          !previous ||
          !['Failed', 'Success'].includes(previous.state) ||
          !terminalCommand(prevObs) ||
          !previous.command_intent)
      ) {
        throw new ApiError('conflict');
      }
      if (
        intent.kind === 'bootstrap' &&
        (node || (previous && (previous.stage !== 'Retired' || previous.next_run_at || previous.lease_owner)))
      ) {
        throw new ApiError('conflict');
      }
      if (
        intent.kind === 'decommission' &&
        (!previous || (previous.command_intent && !terminalCommand(prevObs)))
      ) {
        throw new ApiError('conflict');
      }
      if (
        intent.kind === 'regenerate-unused' &&
        (!previous ||
          node ||
          !['Pending', 'Failed', 'Expired'].includes(previous.state) ||
          ['Retired', 'CleanupRequired', 'Decommissioning', 'AwaitingBootstrap'].includes(previous.stage) ||
          previous.desired_preset_version_id !== intent.presetVersionId ||
          previous.registered_at ||
          previous.command_intent ||
          previous.config_started_at ||
          (await tx.managedNodeBinding.count({ where: { server_id: serverId } })) > 0)
      ) {
        throw new ApiError('conflict');
      }

      const preset = await tx.profileVersion.findFirst({
        where: { id: intent.presetVersionId, status: 'published', profile: { os: server.os } },
      });
      if (
        !preset ||
        (intent.kind !== 'decommission' &&
          !this.presetMatches(
            narrowChoice(server.os, PLATFORMS),
            preset.id,
            intent.configurationVersion,
            preset.checksum,
            preset.config,
          ))
      ) {
        throw new ApiError('provisioning_not_ready');
      }

      const createsActivation = intent.kind === 'bootstrap' || intent.kind === 'regenerate-unused';
      if (createsActivation) {
        const [slots, activeServers, activeLeases] = await Promise.all([
          this.countReservedSlots(tx),
          tx.server.count({ where: { archived_at: null } }),
          tx.onboardingAttempt.count({ where: { lease_expires_at: { gt: clock } } }),
        ]);
        if (
          slots + (previous && previous.stage !== 'Retired' ? 0 : 1) > 5 ||
          activeServers > 5 ||
          activeLeases >= 2
        ) {
          throw new ApiError('conflict');
        }
      }

      const registered = intent.kind === 'retry-config';
      const a = await tx.onboardingAttempt.create({
        data: {
          id: randomUUID(),
          server_id: serverId,
          enrollment_id:
            node?.enrollment_id ?? (intent.kind === 'decommission' ? previous!.enrollment_id : randomUUID()),
          generation: server.onboarding_generation + 1,
          intent: intent.kind,
          actor_issuer: actor.issuer,
          actor_subject: actor.subject,
          request_id: intent.requestId,
          desired_preset_version_id: preset.id,
          desired_preset_hash: preset.checksum,
          configuration_version: intent.configurationVersion,
          agent_metadata: node && previous?.agent_metadata ? toJson(previous.agent_metadata) : Prisma.DbNull,
          state: registered ? 'Registered' : 'Pending',
          stage: registered
            ? 'ApplyingConfig'
            : intent.kind === 'decommission'
              ? 'Decommissioning'
              : intent.kind === 'regenerate-unused'
                ? 'CleanupRequired'
                : 'CreatingActivation',
          error_code: intent.kind === 'regenerate-unused' ? 'cleanup_required' : null,
          registered_at: registered ? clock : null,
          configuration_deadline: registered ? new Date(+clock + 1_800_000) : null,
          registration_deadline: createsActivation ? new Date(+clock + 3_600_000) : null,
          next_run_at: intent.kind === 'regenerate-unused' ? null : clock,
          created_at: clock,
          updated_at: clock,
          lease_owner: createsActivation ? randomUUID() : null,
          lease_expires_at: createsActivation ? new Date(+clock + 120_000) : null,
        },
      });
      await createRequestReceipt(tx, actor, intent.requestId, a.id, intent.kind);
      await tx.server.update({
        where: { id: serverId },
        data: { onboarding_generation: a.generation, onboarding_state: a.state, updated_at: clock },
      });
      if (intent.kind === 'retry-config' || intent.kind === 'decommission') {
        await tx.managedNodeBinding.updateMany({
          where: { server_id: serverId, state: { not: 'Retired' } },
          data: {
            generation: a.generation,
            desired_preset_version_id: a.desired_preset_version_id,
            desired_preset_hash: a.desired_preset_hash,
            updated_at: clock,
            ...(intent.kind === 'decommission'
              ? { state: 'Decommissioning', monitoring_health: 'Unknown' }
              : { monitoring_health: 'Unknown' }),
          },
        });
      }
      if (intent.kind === 'decommission') {
        await tx.decommissionProtocol.create({
          data: { attempt_id: a.id, deadline: new Date(+clock + 1_800_000), simple_phase: 'AwaitPrevious' },
        });
      }

      await appendOnboardingAudit(
        this.audit,
        tx,
        a,
        intent.kind === 'decommission' ? 'decommission_intent' : 'onboarding_intent',
        actor,
      );
      return loadSnapshot(tx, a, 'Created');
    });
  }

  async current(serverId: string): Promise<AttemptSnapshot | null> {
    if (!isUuid(serverId)) throw new ApiError('invalid_request');
    return this.db.withTransaction(async (tx) => {
      const server = await tx.server.findUnique({ where: { id: serverId } });
      if (!server) throw new ApiError('not_found');
      const attempt = await tx.onboardingAttempt.findFirst({
        where: { server_id: serverId, generation: server.onboarding_generation },
      });
      return attempt ? loadSnapshot(tx, attempt) : null;
    });
  }

  async regenerationSource(a: AttemptSnapshot): Promise<AttemptSnapshot | null> {
    return this.db.withTransaction(async (tx) => {
      const row = await tx.onboardingAttempt.findFirst({
        where: { server_id: a.serverId, generation: { lt: a.generation } },
        orderBy: { generation: 'desc' },
      });
      return row ? loadSnapshot(tx, row) : null;
    });
  }

  async consumePreparedBootstrap(
    serverId: string,
    actor: IntentActor,
    intent: DurableIntent,
    now: Date,
  ): Promise<AttemptSnapshot | null> {
    if (
      !isUuid(serverId) ||
      !isUuid(intent.requestId) ||
      !isUuid(intent.presetVersionId) ||
      !HASH_PATTERN.test(intent.configurationVersion) ||
      intent.kind !== 'bootstrap' ||
      !validTime(now)
    ) {
      throw new ApiError('invalid_request');
    }

    return this.db.withTransaction(async (tx) => {
      await capacityLock(tx);
      await lockServer(tx, serverId);

      const receipt = await findRequestReceipt(tx, actor, intent.requestId);
      if (receipt) {
        const old = await tx.onboardingAttempt.findUniqueOrThrow({ where: { id: receipt.attempt_id } });
        if (
          receipt.intent !== 'bootstrap' ||
          old.server_id !== serverId ||
          old.desired_preset_version_id !== intent.presetVersionId ||
          old.configuration_version !== intent.configurationVersion
        ) {
          throw new ApiError('conflict');
        }
        return loadSnapshot(tx, old);
      }

      const server = await tx.server.findUniqueOrThrow({ where: { id: serverId } });
      if (server.archived_at) throw new ApiError('conflict');
      const a = await tx.onboardingAttempt.findFirst({
        where: { server_id: serverId, generation: server.onboarding_generation },
      });
      if (!a || a.stage !== 'AwaitingBootstrap') return null;

      const [clock, bindingCount, activeServers, activeLeases] = await Promise.all([
        databaseNow(tx),
        tx.managedNodeBinding.count({ where: { server_id: serverId } }),
        tx.server.count({ where: { archived_at: null } }),
        tx.onboardingAttempt.count({ where: { lease_expires_at: { gt: now } } }),
      ]);
      if (
        a.intent !== 'regenerate-unused' ||
        a.actor_issuer !== actor.issuer ||
        a.actor_subject !== actor.subject ||
        a.state !== 'Pending' ||
        a.activation_id ||
        a.lease_owner ||
        a.next_run_at ||
        a.desired_preset_version_id !== intent.presetVersionId ||
        a.configuration_version !== intent.configurationVersion ||
        !/^unused-(?:deleted|denied)\.[a-f0-9-]{36}$/.test(a.retry_cursor ?? '') ||
        !a.registration_deadline ||
        +a.registration_deadline <= +clock ||
        bindingCount > 0 ||
        activeServers > 5 ||
        activeLeases >= 2
      ) {
        throw new ApiError('conflict');
      }

      const changed = await tx.onboardingAttempt.update({
        where: { id: a.id },
        data: {
          stage: 'CreatingActivation',
          error_code: null,
          next_run_at: clock,
          lease_owner: randomUUID(),
          lease_expires_at: new Date(+clock + 120_000),
          lease_version: { increment: 1 },
          updated_at: clock,
        },
      });
      await createRequestReceipt(tx, actor, intent.requestId, a.id, 'bootstrap');
      await appendOnboardingAudit(this.audit, tx, changed, 'onboarding_intent', actor, intent.requestId);
      return loadSnapshot(tx, changed, 'Created');
    });
  }

  async finishUnusedRegeneration(
    a: AttemptSnapshot,
    outcome: UnusedRegenerationOutcome,
    now: Date,
  ): Promise<'Applied' | 'Fenced'> {
    return this.db.withTransaction(async (tx) => {
      const row = await lockFencedAttempt(tx, a.id, a.generation, a.leaseVersion, a.leaseOwner, now);
      if (!row) return 'Fenced';
      if (row.intent !== 'regenerate-unused' || row.stage !== 'CleanupRequired') {
        throw new ApiError('conflict');
      }

      let marker: string | null = null;
      if (outcome.kind === 'DeletedUnused' || outcome.kind === 'DeniedAbsent') {
        const [old, bindingCount] = await Promise.all([
          tx.onboardingAttempt.findFirst({
            where: { server_id: row.server_id, generation: { lt: row.generation } },
            orderBy: { generation: 'desc' },
          }),
          tx.managedNodeBinding.count({ where: { server_id: row.server_id } }),
        ]);
        const baseInvalid =
          !old ||
          old.id !== outcome.sourceAttemptId ||
          old.registered_at ||
          old.command_intent ||
          old.config_started_at ||
          bindingCount > 0;
        if (outcome.kind === 'DeletedUnused') {
          if (
            baseInvalid ||
            !isUuid(outcome.activationId) ||
            (old.activation_id && old.activation_id !== outcome.activationId)
          ) {
            throw new ApiError('conflict');
          }
          marker = `unused-deleted.${outcome.activationId}`;
        } else {
          if (baseInvalid || old.error_code !== 'permission_denied' || old.activation_id) {
            throw new ApiError('conflict');
          }
          marker = `unused-denied.${old.id}`;
        }
      }

      const clock = await databaseNow(tx);
      const changed = await tx.onboardingAttempt.update({
        where: { id: row.id },
        data: {
          stage: marker ? 'AwaitingBootstrap' : 'CleanupRequired',
          error_code: marker ? null : 'cleanup_required',
          retry_cursor: marker,
          next_run_at: null,
          lease_owner: null,
          lease_expires_at: null,
          lease_version: { increment: 1 },
          updated_at: clock,
        },
      });
      await appendOnboardingAudit(this.audit, tx, changed, 'onboarding_transition');
      return 'Applied';
    });
  }

  async recordDecommission(
    serverId: string,
    actor: IntentActor,
    requestId: string,
  ): Promise<AttemptSnapshot> {
    const a = await this.current(serverId);
    if (!a?.configurationVersion) throw new ApiError('conflict');
    return this.recordIntent(
      serverId,
      actor,
      {
        kind: 'decommission',
        requestId,
        presetVersionId: a.presetVersionId,
        configurationVersion: a.configurationVersion,
      },
      new Date(),
    );
  }
}
