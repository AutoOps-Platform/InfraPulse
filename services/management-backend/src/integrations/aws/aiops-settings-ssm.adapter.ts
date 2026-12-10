import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { fromHttp } from '@aws-sdk/credential-provider-http';

export interface AiopsRuntimeSettingsState {
  telegramAdminChatId: string;
  botLanguage: 'vi' | 'en';
  telegramNotificationsEnabled: boolean;
  telegramApprovalTtlSeconds: number;
  defaultProvider: 'deepseek' | 'gemini';
  enableProviderFallback: boolean;
  deepseekModel: string;
  deepseekReasoningModel: string;
  geminiModel: string;
  dedupCooldownSeconds: number;
  cacheTtlSeconds: number;
}

export interface AiopsSettingsSsmPort {
  isConfigured(): boolean;
  getParameterNames(): {
    telegramChatIdParam: string;
    runtimeSettingsParam: string;
  };
  readSettings(): Promise<Partial<AiopsRuntimeSettingsState>>;
  writeSettings(
    settings: AiopsRuntimeSettingsState,
  ): Promise<{ ssmPersisted: boolean; updatedParameters: string[] }>;
}

export const AIOPS_SETTINGS_SSM_PORT = Symbol('AIOPS_SETTINGS_SSM_PORT');

const SSM_PARAM_NAME_RE = /^\/infrapulse\/[A-Za-z0-9._-]+\/aiops\/[A-Za-z0-9._-]+$/;

function validParamName(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  return SSM_PARAM_NAME_RE.test(trimmed) ? trimmed : '';
}

function isParameterNotFound(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'ParameterNotFound';
}

export function createAiopsSettingsSsmAdapter(
  env: NodeJS.ProcessEnv = process.env,
): AiopsSettingsSsmPort {
  const telegramChatIdParam = validParamName(env.AIOPS_TELEGRAM_CHAT_ID_PARAM);
  const runtimeSettingsParam = validParamName(env.AIOPS_RUNTIME_SETTINGS_PARAM);
  const region = (env.AWS_REGION ?? 'ap-southeast-1').trim() || 'ap-southeast-1';

  let client: SSMClient | undefined;
  const getClient = (): SSMClient => {
    if (!client) {
      const relativeUri = env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI?.trim();
      const credentials = relativeUri
        ? fromHttp({
            awsContainerCredentialsRelativeUri: relativeUri,
            awsContainerCredentialsFullUri: '',
            awsContainerAuthorizationToken: '',
            awsContainerAuthorizationTokenFile: '',
          })
        : undefined;
      client = new SSMClient({
        region,
        ...(credentials ? { credentials } : {}),
        maxAttempts: 2,
      });
    }
    return client;
  };

  return {
    isConfigured() {
      return Boolean(telegramChatIdParam || runtimeSettingsParam);
    },

    getParameterNames() {
      return { telegramChatIdParam, runtimeSettingsParam };
    },

    async readSettings(): Promise<Partial<AiopsRuntimeSettingsState>> {
      if (!telegramChatIdParam && !runtimeSettingsParam) {
        return {};
      }
      const ssm = getClient();
      const result: Partial<AiopsRuntimeSettingsState> = {};

      if (runtimeSettingsParam) {
        try {
          const resp = await ssm.send(
            new GetParameterCommand({
              Name: runtimeSettingsParam,
              WithDecryption: false,
            }),
          );
          const raw = resp.Parameter?.Value;
          if (raw) {
            const parsed: unknown = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const obj = parsed as Record<string, unknown>;
              if (obj.botLanguage === 'vi' || obj.botLanguage === 'en') {
                result.botLanguage = obj.botLanguage;
              }
              if (typeof obj.telegramNotificationsEnabled === 'boolean') {
                result.telegramNotificationsEnabled = obj.telegramNotificationsEnabled;
              }
              if (typeof obj.telegramApprovalTtlSeconds === 'number') {
                result.telegramApprovalTtlSeconds = obj.telegramApprovalTtlSeconds;
              }
              if (obj.defaultProvider === 'deepseek' || obj.defaultProvider === 'gemini') {
                result.defaultProvider = obj.defaultProvider;
              }
              if (typeof obj.enableProviderFallback === 'boolean') {
                result.enableProviderFallback = obj.enableProviderFallback;
              }
              if (typeof obj.deepseekModel === 'string' && obj.deepseekModel.trim()) {
                result.deepseekModel = obj.deepseekModel.trim();
              }
              if (
                typeof obj.deepseekReasoningModel === 'string' &&
                obj.deepseekReasoningModel.trim()
              ) {
                result.deepseekReasoningModel = obj.deepseekReasoningModel.trim();
              }
              if (typeof obj.geminiModel === 'string' && obj.geminiModel.trim()) {
                result.geminiModel = obj.geminiModel.trim();
              }
              if (typeof obj.dedupCooldownSeconds === 'number') {
                result.dedupCooldownSeconds = obj.dedupCooldownSeconds;
              }
              if (typeof obj.cacheTtlSeconds === 'number') {
                result.cacheTtlSeconds = obj.cacheTtlSeconds;
              }
            }
          }
        } catch (err) {
          if (!isParameterNotFound(err)) {
            throw err;
          }
        }
      }

      if (telegramChatIdParam) {
        try {
          const resp = await ssm.send(
            new GetParameterCommand({
              Name: telegramChatIdParam,
              WithDecryption: true,
            }),
          );
          if (typeof resp.Parameter?.Value === 'string') {
            result.telegramAdminChatId = resp.Parameter.Value.trim();
          }
        } catch (err) {
          if (!isParameterNotFound(err)) {
            throw err;
          }
        }
      }

      return result;
    },

    async writeSettings(
      settings: AiopsRuntimeSettingsState,
    ): Promise<{ ssmPersisted: boolean; updatedParameters: string[] }> {
      if (!telegramChatIdParam && !runtimeSettingsParam) {
        return { ssmPersisted: false, updatedParameters: [] };
      }
      const ssm = getClient();
      const updatedParameters: string[] = [];

      if (telegramChatIdParam && settings.telegramAdminChatId.trim()) {
        await ssm.send(
          new PutParameterCommand({
            Name: telegramChatIdParam,
            Value: settings.telegramAdminChatId.trim(),
            Type: 'SecureString',
            Overwrite: true,
          }),
        );
        updatedParameters.push(telegramChatIdParam);
      }

      if (runtimeSettingsParam) {
        const runtimePayload = {
          botLanguage: settings.botLanguage,
          telegramNotificationsEnabled: settings.telegramNotificationsEnabled,
          telegramApprovalTtlSeconds: settings.telegramApprovalTtlSeconds,
          defaultProvider: settings.defaultProvider,
          enableProviderFallback: settings.enableProviderFallback,
          deepseekModel: settings.deepseekModel,
          deepseekReasoningModel: settings.deepseekReasoningModel,
          geminiModel: settings.geminiModel,
          dedupCooldownSeconds: settings.dedupCooldownSeconds,
          cacheTtlSeconds: settings.cacheTtlSeconds,
        };
        await ssm.send(
          new PutParameterCommand({
            Name: runtimeSettingsParam,
            Value: JSON.stringify(runtimePayload),
            Type: 'String',
            Overwrite: true,
          }),
        );
        updatedParameters.push(runtimeSettingsParam);
      }

      return { ssmPersisted: updatedParameters.length > 0, updatedParameters };
    },
  };
}
