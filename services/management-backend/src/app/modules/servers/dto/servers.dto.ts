import { ApiProperty } from '@nestjs/swagger';
import {
  IsIn,
  IsString,
  Length,
  Validate,
  ValidateIf,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';
import type { Prisma } from '../../../../generated/prisma/client.js';
import type { CommandObservation } from '../../../../integrations/aws/aws.port.js';
import { IsSafeText, hasControlChars } from '../../../common/pagination.js';
import type { OnboardingProgress } from '../../onboarding/dto/onboarding.dto.js';

export { serverDto } from '../mappers/server.mapper.js';

const RESERVED_METADATA_KEYS = new Set([
  'password',
  'secret',
  'token',
  'api_key',
  'authorization',
]);

@ValidatorConstraint({ name: 'inventoryMetadata', async: false })
class InventoryMetadata implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;

    const visitNode = (item: unknown, depth: number): boolean => {
      if (depth > 4) return false;
      if (item === null || typeof item === 'boolean') return true;
      if (typeof item === 'number') return Number.isFinite(item);
      if (typeof item === 'string') return item.length <= 512 && !hasControlChars(item);
      if (Array.isArray(item)) return item.every((child) => visitNode(child, depth + 1));
      if (typeof item !== 'object') return false;
      return Object.entries(item).every(
        ([key, child]) =>
          key.length > 0 &&
          key.length <= 64 &&
          !hasControlChars(key) &&
          !RESERVED_METADATA_KEYS.has(key.toLowerCase()) &&
          visitNode(child, depth + 1),
      );
    };

    try {
      return Buffer.byteLength(JSON.stringify(value), 'utf8') <= 4096 && visitNode(value, 1);
    } catch {
      return false;
    }
  }
}

export class CreateServerDto {
  @ApiProperty({ minLength: 1, maxLength: 128 })
  @IsString()
  @Length(1, 128)
  @IsSafeText(1, 128)
  name!: string;

  @ApiProperty({ enum: ['linux', 'windows'] })
  @IsIn(['linux', 'windows'])
  os!: 'linux' | 'windows';

  @ApiProperty({ minLength: 1, maxLength: 64 })
  @IsString()
  @Length(1, 64)
  @IsSafeText(1, 64)
  environment!: string;

  @ApiProperty({ selfRequired: false, type: 'object', additionalProperties: true })
  @ValidateIf((_o, value) => value !== undefined)
  @Validate(InventoryMetadata)
  metadata?: Prisma.InputJsonObject;
}

export class PatchServerDto {
  @ApiProperty({ required: false, minLength: 1, maxLength: 128 })
  @ValidateIf((_o, v) => v !== undefined)
  @IsString()
  @Length(1, 128)
  @IsSafeText(1, 128)
  name?: string;

  @ApiProperty({ required: false, enum: ['linux', 'windows'] })
  @ValidateIf((_o, v) => v !== undefined)
  @IsIn(['linux', 'windows'])
  os?: 'linux' | 'windows';

  @ApiProperty({ required: false, minLength: 1, maxLength: 64 })
  @ValidateIf((_o, v) => v !== undefined)
  @IsString()
  @Length(1, 64)
  @IsSafeText(1, 64)
  environment?: string;

  @ApiProperty({ selfRequired: false, type: 'object', additionalProperties: true })
  @ValidateIf((_o, v) => v !== undefined)
  @Validate(InventoryMetadata)
  metadata?: Prisma.InputJsonObject;
}

export const serverSelect = {
  id: true,
  name: true,
  os: true,
  environment: true,
  metadata: true,
  created_at: true,
  updated_at: true,
  archived_at: true,
  onboarding_state: true,
  onboarding_generation: true,
  onboarding_attempts: {
    orderBy: { generation: 'desc' },
    take: 1,
    select: {
      id: true,
      enrollment_id: true,
      generation: true,
      state: true,
      stage: true,
      activation_expires_at: true,
      next_run_at: true,
      error_code: true,
      desired_preset_hash: true,
      config_started_at: true,
      config_applied_at: true,
      configuration_version: true,
      command_intent: true,
      command_observation: true,
      verified_observation: true,
      agent_metadata: true,
    },
  },
  managed_node_bindings: {
    orderBy: { generation: 'desc' },
    take: 1,
    select: {
      server_id: true,
      managed_node_id: true,
      platform: true,
      account_id: true,
      region: true,
      desired_preset_hash: true,
      state: true,
      generation: true,
      enrollment_id: true,
      monitoring_health: true,
      last_observed_sample_at: true,
      last_successful_query_at: true,
      alert_receipt: {
        select: {
          state: true,
          generation: true,
          desired_hash: true,
          synced_at: true,
          owned_uids: true,
        },
      },
    },
  },
} as const;

export interface DashboardContext {
  serverId: string;
  nodeId: string;
  enrollmentId: string;
  generation: number;
  platform: 'linux' | 'windows';
  presetHash: string;
  state: 'Active';
  resources: { id: string; dimensions: { name: string; value: string }[] }[];
}

export interface ConfigurationObservation {
  version: string | null;
  status: CommandObservation['status'] | null;
  requestedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export class ServerDto {
  @ApiProperty({ type: 'object', additionalProperties: false })
  readonly configuration!: ConfigurationObservation;
  @ApiProperty({ type: [String] }) readonly alertRuleUids!: string[];
  @ApiProperty({ type: 'object', additionalProperties: false })
  readonly onboarding!: OnboardingProgress;
  @ApiProperty({ type: 'object', additionalProperties: false, nullable: true })
  readonly dashboardContext!: DashboardContext | null;
  @ApiProperty({ format: 'uuid' }) readonly id!: string;
  @ApiProperty({ minLength: 1, maxLength: 128 }) readonly name!: string;
  @ApiProperty({ enum: ['linux', 'windows'] }) readonly os!: string;
  @ApiProperty({ minLength: 1, maxLength: 64 }) readonly environment!: string;
  @ApiProperty({ type: 'object', additionalProperties: true }) readonly metadata!: Prisma.JsonValue;
  @ApiProperty({ format: 'date-time' }) readonly created_at!: string;
  @ApiProperty({ format: 'date-time' }) readonly updated_at!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  readonly archived_at!: string | null;
}

export const SERVER_FILTERS = Object.freeze([
  'os',
  'environment',
  'group',
  'archive',
  'name',
] as const);
