import { Injectable } from '@nestjs/common';
import type { AgentCommand, CommandObservation } from '../../../../integrations/aws/aws.port.js';
import type {
  DurableIntent,
  IntentActor,
  LeasedAttempt,
  OnboardingStore,
} from '../mappers/onboarding-snapshot.mapper.js';
import type { CleanupState } from '../services/decommission.service.js';
import type { AttemptSnapshot, Transition } from '../services/onboarding-state.policy.js';
import { DecommissionRepository } from './decommission.repository.js';
import {
  OnboardingIntentRepository,
  type UnusedRegenerationOutcome,
} from './onboarding-intent.repository.js';
import { OnboardingQueueRepository } from './onboarding-queue.repository.js';

export type { PresetMatcher } from '../services/onboarding-state.policy.js';
export type {
  DurableIntent,
  IntentActor,
  LeasedAttempt,
  OnboardingStore,
} from '../mappers/onboarding-snapshot.mapper.js';

@Injectable()
export class OnboardingRepository implements OnboardingStore {
  constructor(
    private readonly intents: OnboardingIntentRepository,
    private readonly queue: OnboardingQueueRepository,
    private readonly decommission: DecommissionRepository,
  ) {}

  recordIntent(serverId: string, actor: IntentActor, intent: DurableIntent, now: Date) {
    return this.intents.recordIntent(serverId, actor, intent, now);
  }

  current(serverId: string) {
    return this.intents.current(serverId);
  }

  regenerationSource(a: AttemptSnapshot) {
    return this.intents.regenerationSource(a);
  }

  consumePreparedBootstrap(serverId: string, actor: IntentActor, intent: DurableIntent, now: Date) {
    return this.intents.consumePreparedBootstrap(serverId, actor, intent, now);
  }

  finishUnusedRegeneration(a: AttemptSnapshot, outcome: UnusedRegenerationOutcome, now: Date) {
    return this.intents.finishUnusedRegeneration(a, outcome, now);
  }

  recordDecommission(serverId: string, actor: IntentActor, requestId: string) {
    return this.intents.recordDecommission(serverId, actor, requestId);
  }

  claimDue(limit: number, owner: string, now: Date) {
    return this.queue.claimDue(limit, owner, now);
  }

  heartbeat(id: string, generation: number, version: number, owner: string, now: Date) {
    return this.queue.heartbeat(id, generation, version, owner, now);
  }

  beginCommand(a: LeasedAttempt, command: AgentCommand, previous: CommandObservation | null, now: Date) {
    return this.queue.beginCommand(a, command, previous, now);
  }

  commitTransition(id: string, generation: number, version: number, transition: Transition) {
    return this.queue.commitTransition(id, generation, version, transition);
  }

  cleanupState(a: LeasedAttempt, now: Date) {
    return this.decommission.cleanupState(a, now);
  }

  cleanupCheckpoint(
    a: LeasedAttempt,
    phase: CleanupState['phase'],
    now: Date,
    observation?: CommandObservation,
  ) {
    return this.decommission.cleanupCheckpoint(a, phase, now, observation);
  }

  beginDeregister(a: LeasedAttempt, now: Date) {
    return this.decommission.beginDeregister(a, now);
  }

  finalizeDecommission(a: LeasedAttempt, now: Date) {
    return this.decommission.finalizeDecommission(a, now);
  }
}
