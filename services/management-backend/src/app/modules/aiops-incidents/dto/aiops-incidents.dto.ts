import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import type { AiopsIncident } from '../../../../generated/prisma/client.js';

export const AIOPS_SEVERITIES = ['low', 'medium', 'critical'] as const;
export const AIOPS_ALERT_STATUSES = ['firing', 'resolved'] as const;
export const AIOPS_DOMAINS = ['vm', 'container', 'ssl', 'backup', 'other'] as const;
export const AIOPS_APPROVAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'expired',
  'not_required',
] as const;

export class RecordAiopsIncidentDto {
  @ApiProperty({ maxLength: 128 })
  @IsString()
  @Length(1, 128)
  fingerprint!: string;

  @ApiPropertyOptional({ maxLength: 128 })
  @IsOptional()
  @IsString()
  @Length(1, 128)
  correlationId?: string | null;

  @ApiProperty({ maxLength: 128 })
  @IsString()
  @Length(1, 128)
  alertName!: string;

  @ApiPropertyOptional({ enum: AIOPS_DOMAINS, default: 'vm' })
  @IsOptional()
  @IsString()
  @Length(1, 32)
  domain?: string;

  @ApiProperty({ maxLength: 255 })
  @IsString()
  @Length(1, 255)
  targetId!: string;

  @ApiProperty({ maxLength: 128 })
  @IsString()
  @Length(1, 128)
  serverId!: string;

  @ApiProperty({ enum: AIOPS_SEVERITIES })
  @IsString()
  @IsIn(AIOPS_SEVERITIES)
  severity!: string;

  @ApiPropertyOptional({ enum: AIOPS_ALERT_STATUSES, default: 'firing' })
  @IsOptional()
  @IsString()
  @IsIn(AIOPS_ALERT_STATUSES)
  alertStatus?: string;

  @ApiProperty({ maxLength: 64 })
  @IsString()
  @Length(1, 64)
  strategy!: string;

  @ApiProperty()
  @IsString()
  @Length(1, 4000)
  summary!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(0, 8000)
  understanding?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(0, 8000)
  proposedResolution?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(0, 4000)
  expectedImpact?: string | null;

  @ApiPropertyOptional({ maxLength: 128 })
  @IsOptional()
  @IsString()
  @Length(1, 128)
  recommendedActionId?: string | null;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  evidence?: string[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  possibleCauses?: string[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  mcpTools?: string[];

  @ApiPropertyOptional({ maxLength: 32 })
  @IsOptional()
  @IsString()
  @Length(1, 32)
  llmProvider?: string;

  @ApiPropertyOptional({ maxLength: 128 })
  @IsOptional()
  @IsString()
  @Length(1, 128)
  llmModel?: string;

  @ApiPropertyOptional({ minimum: 0, maximum: 1 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  confidence?: number;

  @ApiPropertyOptional({ maxLength: 64 })
  @IsOptional()
  @IsString()
  @Length(1, 64)
  approvalId?: string | null;

  @ApiPropertyOptional({ enum: AIOPS_APPROVAL_STATUSES })
  @IsOptional()
  @IsString()
  @IsIn(AIOPS_APPROVAL_STATUSES)
  approvalStatus?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  telegramMessageId?: number | null;
}

export class RecordApprovalDecisionDto {
  @ApiProperty({ enum: ['approved', 'rejected'] })
  @IsString()
  @IsIn(['approved', 'rejected'])
  decision!: 'approved' | 'rejected';

  @ApiPropertyOptional({ maxLength: 128 })
  @IsOptional()
  @IsString()
  @Length(1, 128)
  decidedBy?: string;
}

export class ResolveAiopsIncidentDto {
  @ApiProperty({ maxLength: 128 })
  @IsString()
  @Length(1, 128)
  fingerprint!: string;
}

export const AIOPS_CHAT_ROLES = ['user', 'assistant'] as const;
export const AIOPS_CHAT_LANGUAGES = ['auto', 'vi', 'en'] as const;

export class AiopsChatTurnDto {
  @ApiProperty({ enum: AIOPS_CHAT_ROLES })
  @IsString()
  @IsIn(AIOPS_CHAT_ROLES)
  role!: 'user' | 'assistant';

  @ApiProperty({ minLength: 1, maxLength: 4000 })
  @IsString()
  @Length(1, 4000)
  content!: string;
}

export class AiopsChatRequestDto {
  @ApiProperty({ minLength: 1, maxLength: 2000 })
  @IsString()
  @Length(1, 2000)
  message!: string;

  @ApiPropertyOptional({ type: [AiopsChatTurnDto], maxItems: 10 })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => AiopsChatTurnDto)
  history?: AiopsChatTurnDto[];

  @ApiPropertyOptional({ enum: AIOPS_CHAT_LANGUAGES, default: 'auto' })
  @IsOptional()
  @IsString()
  @IsIn(AIOPS_CHAT_LANGUAGES)
  language?: 'auto' | 'vi' | 'en';

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  reasoning_mode?: boolean;
}

export class AiopsPredictiveScanRequestDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 168, default: 24 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(168)
  lookback_hours?: number;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  notify_telegram?: boolean;
}

export const AIOPS_BOT_LANGUAGES = ['vi', 'en'] as const;
export const AIOPS_PROVIDERS = ['deepseek', 'gemini'] as const;

export class UpdateAiopsSettingsDto {
  @ApiPropertyOptional({ maxLength: 128 })
  @IsOptional()
  @IsString()
  @Length(0, 128)
  telegramAdminChatId?: string;

  @ApiPropertyOptional({ enum: AIOPS_BOT_LANGUAGES })
  @IsOptional()
  @IsString()
  @IsIn(AIOPS_BOT_LANGUAGES)
  botLanguage?: 'vi' | 'en';

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  telegramNotificationsEnabled?: boolean;

  @ApiPropertyOptional({ minimum: 60, maximum: 604800 })
  @IsOptional()
  @IsInt()
  @Min(60)
  @Max(604800)
  telegramApprovalTtlSeconds?: number;

  @ApiPropertyOptional({ enum: AIOPS_PROVIDERS })
  @IsOptional()
  @IsString()
  @IsIn(AIOPS_PROVIDERS)
  defaultProvider?: 'deepseek' | 'gemini';

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  enableProviderFallback?: boolean;

  @ApiPropertyOptional({ maxLength: 64 })
  @IsOptional()
  @IsString()
  @Length(2, 64)
  deepseekModel?: string;

  @ApiPropertyOptional({ maxLength: 64 })
  @IsOptional()
  @IsString()
  @Length(2, 64)
  deepseekReasoningModel?: string;

  @ApiPropertyOptional({ maxLength: 64 })
  @IsOptional()
  @IsString()
  @Length(2, 64)
  geminiModel?: string;

  @ApiPropertyOptional({ minimum: 0, maximum: 86400 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(86400)
  dedupCooldownSeconds?: number;

  @ApiPropertyOptional({ minimum: 0, maximum: 86400 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(86400)
  cacheTtlSeconds?: number;
}

export class TestAiopsTelegramDto {
  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @Length(0, 500)
  message?: string;
}

export class AiopsIncidentDto {
  @ApiProperty({ format: 'uuid' }) readonly id!: string;
  @ApiProperty() readonly fingerprint!: string;
  @ApiProperty({ type: String, nullable: true }) readonly correlationId!: string | null;
  @ApiProperty() readonly alertName!: string;
  @ApiProperty() readonly domain!: string;
  @ApiProperty() readonly targetId!: string;
  @ApiProperty() readonly serverId!: string;
  @ApiProperty() readonly severity!: string;
  @ApiProperty() readonly alertStatus!: string;
  @ApiProperty() readonly strategy!: string;
  @ApiProperty() readonly summary!: string;
  @ApiProperty({ type: String, nullable: true }) readonly understanding!: string | null;
  @ApiProperty({ type: String, nullable: true }) readonly proposedResolution!: string | null;
  @ApiProperty({ type: String, nullable: true }) readonly expectedImpact!: string | null;
  @ApiProperty({ type: String, nullable: true }) readonly recommendedActionId!: string | null;
  @ApiProperty({ type: [String] }) readonly evidence!: string[];
  @ApiProperty({ type: [String] }) readonly possibleCauses!: string[];
  @ApiProperty({ type: [String] }) readonly mcpTools!: string[];
  @ApiProperty() readonly llmProvider!: string;
  @ApiProperty() readonly llmModel!: string;
  @ApiProperty() readonly confidence!: number;
  @ApiProperty({ type: String, nullable: true }) readonly approvalId!: string | null;
  @ApiProperty() readonly approvalStatus!: string;
  @ApiProperty({ type: String, nullable: true }) readonly decidedBy!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) readonly decidedAt!: string | null;
  @ApiProperty({ type: String, nullable: true }) readonly remediationStatus!: string | null;
  @ApiProperty({ type: String, nullable: true }) readonly remediationCommandId!: string | null;
  @ApiProperty({ type: String, nullable: true }) readonly remediationOutput!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) readonly remediationAt!: string | null;
  @ApiProperty({ type: Number, nullable: true }) readonly telegramMessageId!: number | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) readonly resolvedAt!: string | null;
  @ApiProperty({ format: 'date-time' }) readonly createdAt!: string;
  @ApiProperty({ format: 'date-time' }) readonly updatedAt!: string;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item));
}

export function aiopsIncidentDto(row: AiopsIncident): AiopsIncidentDto {
  return {
    id: row.id,
    fingerprint: row.fingerprint,
    correlationId: row.correlation_id,
    alertName: row.alert_name,
    domain: row.domain,
    targetId: row.target_id,
    serverId: row.server_id,
    severity: row.severity,
    alertStatus: row.alert_status,
    strategy: row.strategy,
    summary: row.summary,
    understanding: row.understanding,
    proposedResolution: row.proposed_resolution,
    expectedImpact: row.expected_impact,
    recommendedActionId: row.recommended_action_id,
    evidence: asStringArray(row.evidence),
    possibleCauses: asStringArray(row.possible_causes),
    mcpTools: asStringArray(row.mcp_tools),
    llmProvider: row.llm_provider,
    llmModel: row.llm_model,
    confidence: row.confidence,
    approvalId: row.approval_id,
    approvalStatus: row.approval_status,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at ? row.decided_at.toISOString() : null,
    remediationStatus: row.remediation_status,
    remediationCommandId: row.remediation_command_id,
    remediationOutput: row.remediation_output,
    remediationAt: row.remediation_at ? row.remediation_at.toISOString() : null,
    telegramMessageId: row.telegram_message_id,
    resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
