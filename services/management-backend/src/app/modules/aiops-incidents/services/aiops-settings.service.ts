import { Inject, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { z } from 'zod';
import {
  AIOPS_SETTINGS_SSM_PORT,
  createAiopsSettingsSsmAdapter,
  type AiopsRuntimeSettingsState,
  type AiopsSettingsSsmPort,
} from '../../../../integrations/aws/aiops-settings-ssm.adapter.js';
import { ApiError } from '../../../common/errors.js';
import { PrismaService, throwDatabaseError } from '../../../prisma/prisma.service.js';
import { AuditService } from '../../audit/services/audit.service.js';
import type { UserPrincipal } from '../../auth/guards/auth.guard.js';
import {
  AIOPS_BOT_LANGUAGES,
  AIOPS_PROVIDERS,
  type TestAiopsTelegramDto,
  type UpdateAiopsSettingsDto,
} from '../dto/aiops-incidents.dto.js';
import { AiopsProxyService } from './aiops-proxy.service.js';

const AIOPS_SETTINGS_AUDIT_RESOURCE_ID = '00000000-0000-4000-8000-00000000a105';
const MODEL_SLUG_RE = /^[A-Za-z0-9._:/-]{2,64}$/;
const TELEGRAM_CHAT_ID_RE = /^-?\d+$/;

export interface AiopsSettingsResponse extends AiopsRuntimeSettingsState {
  ssmBacked: boolean;
  ssmPersisted?: boolean;
  hotReloaded?: boolean;
  updatedParameters?: string[];
  ssmParameters: {
    telegramChatIdParam: string;
    runtimeSettingsParam: string;
  };
  botTokenConfigured: boolean;
  deepseekKeyConfigured: boolean;
  geminiKeyConfigured: boolean;
  telegramPollingActive: boolean;
}

const TelegramChatIdsSchema = z
  .string()
  .max(128)
  .transform((raw, ctx) => {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    const parts = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0 || parts.length > 5 || parts.some((id) => !TELEGRAM_CHAT_ID_RE.test(id))) {
      ctx.addIssue({ code: 'custom', message: 'Invalid Telegram chat IDs' });
      return z.NEVER;
    }
    return [...new Set(parts)].join(',');
  });

const ModelSlugSchema = z.string().trim().regex(MODEL_SLUG_RE);

const SettingsPatchSchema = z.object({
  telegramAdminChatId: TelegramChatIdsSchema.optional(),
  botLanguage: z.enum(AIOPS_BOT_LANGUAGES).optional(),
  telegramNotificationsEnabled: z.boolean().optional(),
  telegramApprovalTtlSeconds: z.number().int().min(60).max(604_800).optional(),
  defaultProvider: z.enum(AIOPS_PROVIDERS).optional(),
  enableProviderFallback: z.boolean().optional(),
  deepseekModel: ModelSlugSchema.optional(),
  deepseekReasoningModel: ModelSlugSchema.optional(),
  geminiModel: ModelSlugSchema.optional(),
  dedupCooldownSeconds: z.number().int().min(0).max(86_400).optional(),
  cacheTtlSeconds: z.number().int().min(0).max(86_400).optional(),
});

function parseUpstreamSettings(raw: Record<string, unknown>) {
  const str = (v: unknown, fallback: string) =>
    typeof v === 'string' && v.trim() ? v.trim() : fallback;
  const num = (v: unknown, fallback: number) => (typeof v === 'number' ? v : fallback);

  return {
    state: {
      telegramAdminChatId: typeof raw.telegram_admin_chat_id === 'string' ? raw.telegram_admin_chat_id.trim() : '',
      botLanguage: (raw.bot_language === 'en' ? 'en' : 'vi') as AiopsRuntimeSettingsState['botLanguage'],
      telegramNotificationsEnabled: raw.telegram_notifications_enabled !== false,
      telegramApprovalTtlSeconds: num(raw.telegram_approval_ttl_seconds, 86_400),
      defaultProvider: (raw.default_provider === 'gemini' ? 'gemini' : 'deepseek') as AiopsRuntimeSettingsState['defaultProvider'],
      enableProviderFallback: raw.enable_provider_fallback !== false,
      deepseekModel: str(raw.deepseek_model, 'deepseek-chat'),
      deepseekReasoningModel: str(raw.deepseek_reasoning_model, 'deepseek-reasoner'),
      geminiModel: str(raw.gemini_model, 'gemini-2.5-flash'),
      dedupCooldownSeconds: num(raw.dedup_cooldown_seconds, 300),
      cacheTtlSeconds: num(raw.cache_ttl_seconds, 600),
    },
    botTokenConfigured: Boolean(raw.bot_token_configured),
    deepseekKeyConfigured: Boolean(raw.deepseek_key_configured),
    geminiKeyConfigured: Boolean(raw.gemini_key_configured),
    telegramPollingActive: Boolean(raw.telegram_polling_active),
    ssmTelegramChatIdParam: typeof raw.ssm_telegram_chat_id_param === 'string' ? raw.ssm_telegram_chat_id_param : '',
    ssmRuntimeSettingsParam: typeof raw.ssm_runtime_settings_param === 'string' ? raw.ssm_runtime_settings_param : '',
  };
}

@Injectable()
export class AiopsSettingsService {
  private readonly ssmSettings: AiopsSettingsSsmPort;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly proxy: AiopsProxyService,
    @Optional() @Inject(AIOPS_SETTINGS_SSM_PORT) ssmSettings?: AiopsSettingsSsmPort,
  ) {
    this.ssmSettings = ssmSettings ?? createAiopsSettingsSsmAdapter(process.env);
  }

  async getSettings(): Promise<AiopsSettingsResponse> {
    const raw = (await this.proxy.request('/api/v1/settings/runtime', 'GET')) as Record<string, unknown>;
    const upstream = parseUpstreamSettings(raw);

    let ssmValues: Partial<AiopsRuntimeSettingsState> = {};
    if (this.ssmSettings.isConfigured()) {
      try {
        ssmValues = await this.ssmSettings.readSettings();
      } catch {
        throw new ServiceUnavailableException('Failed to read AIOps settings from AWS SSM Parameter Store.');
      }
    }

    const params = this.ssmSettings.getParameterNames();
    return {
      ...upstream.state,
      ...ssmValues,
      ssmBacked: this.ssmSettings.isConfigured(),
      ssmParameters: {
        telegramChatIdParam: params.telegramChatIdParam || upstream.ssmTelegramChatIdParam,
        runtimeSettingsParam: params.runtimeSettingsParam || upstream.ssmRuntimeSettingsParam,
      },
      botTokenConfigured: upstream.botTokenConfigured,
      deepseekKeyConfigured: upstream.deepseekKeyConfigured,
      geminiKeyConfigured: upstream.geminiKeyConfigured,
      telegramPollingActive: upstream.telegramPollingActive,
    };
  }

  async updateSettings(
    input: UpdateAiopsSettingsDto,
    actor: UserPrincipal,
    requestId: string,
  ): Promise<AiopsSettingsResponse> {
    const parsed = SettingsPatchSchema.safeParse(input);
    if (!parsed.success) throw new ApiError('invalid_request');

    const current = await this.getSettings();
    const nextState: AiopsRuntimeSettingsState = {
      telegramAdminChatId: parsed.data.telegramAdminChatId ?? current.telegramAdminChatId,
      botLanguage: parsed.data.botLanguage ?? current.botLanguage,
      telegramNotificationsEnabled: parsed.data.telegramNotificationsEnabled ?? current.telegramNotificationsEnabled,
      telegramApprovalTtlSeconds: parsed.data.telegramApprovalTtlSeconds ?? current.telegramApprovalTtlSeconds,
      defaultProvider: parsed.data.defaultProvider ?? current.defaultProvider,
      enableProviderFallback: parsed.data.enableProviderFallback ?? current.enableProviderFallback,
      deepseekModel: parsed.data.deepseekModel ?? current.deepseekModel,
      deepseekReasoningModel: parsed.data.deepseekReasoningModel ?? current.deepseekReasoningModel,
      geminiModel: parsed.data.geminiModel ?? current.geminiModel,
      dedupCooldownSeconds: parsed.data.dedupCooldownSeconds ?? current.dedupCooldownSeconds,
      cacheTtlSeconds: parsed.data.cacheTtlSeconds ?? current.cacheTtlSeconds,
    };

    let ssmResult = { ssmPersisted: false, updatedParameters: [] as string[] };
    if (this.ssmSettings.isConfigured()) {
      try {
        ssmResult = await this.ssmSettings.writeSettings(nextState);
      } catch {
        throw new ServiceUnavailableException('Failed to persist AIOps settings to AWS SSM Parameter Store.');
      }
    }

    const raw = (await this.proxy.request('/api/v1/settings/runtime', 'PUT', {
      telegram_admin_chat_id: nextState.telegramAdminChatId,
      bot_language: nextState.botLanguage,
      telegram_notifications_enabled: nextState.telegramNotificationsEnabled,
      telegram_approval_ttl_seconds: nextState.telegramApprovalTtlSeconds,
      default_provider: nextState.defaultProvider,
      enable_provider_fallback: nextState.enableProviderFallback,
      deepseek_model: nextState.deepseekModel,
      deepseek_reasoning_model: nextState.deepseekReasoningModel,
      gemini_model: nextState.geminiModel,
      dedup_cooldown_seconds: nextState.dedupCooldownSeconds,
      cache_ttl_seconds: nextState.cacheTtlSeconds,
    })) as Record<string, unknown>;
    const reloaded = parseUpstreamSettings(raw);

    const chatIdCount = nextState.telegramAdminChatId
      ? nextState.telegramAdminChatId.split(',').filter((v) => v.trim().length > 0).length
      : 0;
    await this.prisma
      .$transaction((tx) =>
        this.audit.append(tx, {
          actor,
          operation: 'update',
          target: { type: 'aiops_settings', id: AIOPS_SETTINGS_AUDIT_RESOURCE_ID },
          outcome: 'success',
          request_id: requestId,
          delta: {
            bot_language: nextState.botLanguage,
            telegram_notifications_enabled: nextState.telegramNotificationsEnabled,
            telegram_approval_ttl_seconds: nextState.telegramApprovalTtlSeconds,
            telegram_chat_id_count: chatIdCount,
            default_provider: nextState.defaultProvider,
            enable_provider_fallback: nextState.enableProviderFallback,
            deepseek_model: nextState.deepseekModel,
            deepseek_reasoning_model: nextState.deepseekReasoningModel,
            gemini_model: nextState.geminiModel,
            dedup_cooldown_seconds: nextState.dedupCooldownSeconds,
            cache_ttl_seconds: nextState.cacheTtlSeconds,
            ssm_persisted: ssmResult.ssmPersisted,
          },
        }),
      )
      .catch(throwDatabaseError);

    const params = this.ssmSettings.getParameterNames();
    return {
      ...reloaded.state,
      ssmBacked: this.ssmSettings.isConfigured(),
      ssmPersisted: ssmResult.ssmPersisted,
      hotReloaded: true,
      updatedParameters: ssmResult.updatedParameters,
      ssmParameters: {
        telegramChatIdParam: params.telegramChatIdParam || reloaded.ssmTelegramChatIdParam,
        runtimeSettingsParam: params.runtimeSettingsParam || reloaded.ssmRuntimeSettingsParam,
      },
      botTokenConfigured: reloaded.botTokenConfigured,
      deepseekKeyConfigured: reloaded.deepseekKeyConfigured,
      geminiKeyConfigured: reloaded.geminiKeyConfigured,
      telegramPollingActive: reloaded.telegramPollingActive,
    };
  }

  testTelegram(input: TestAiopsTelegramDto = {}): Promise<unknown> {
    return this.proxy.testTelegram(input);
  }
}
