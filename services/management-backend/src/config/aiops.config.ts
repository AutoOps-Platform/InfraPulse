import { isSafeText } from '../app/common/pagination.js';
import { readSecretFile } from './secret-files.js';

export interface AiopsUpstreamConfig {
  readonly aiopsApiBaseUrl: string;
  readonly aiopsInternalApiKey?: string;
}

let cachedAiopsUpstream: AiopsUpstreamConfig | undefined;

export function normalizeAiopsBaseUrl(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return '';
  if (!isSafeText(trimmed, 2048)) throw new Error('Invalid AIOPS_API_BASE_URL');
  const parsed = new URL(trimmed);
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error('Invalid AIOPS_API_BASE_URL');
  }
  return trimmed.replace(/\/+$/, '');
}

export function cacheAiopsUpstreamConfig(config: AiopsUpstreamConfig): void {
  cachedAiopsUpstream = Object.freeze({ ...config });
}

export function resolveAiopsUpstreamConfig(
  env: NodeJS.ProcessEnv = process.env,
): AiopsUpstreamConfig {
  if (
    env === process.env &&
    cachedAiopsUpstream &&
    env.AIOPS_API_BASE_URL === undefined &&
    env.AIOPS_INTERNAL_API_KEY === undefined
  ) {
    return cachedAiopsUpstream;
  }

  let aiopsApiBaseUrl = '';
  try {
    aiopsApiBaseUrl = normalizeAiopsBaseUrl(env.AIOPS_API_BASE_URL);
  } catch {
    aiopsApiBaseUrl = '';
  }

  let aiopsInternalApiKey: string | undefined;
  const directKey = env.AIOPS_INTERNAL_API_KEY?.trim();
  if (directKey && isSafeText(directKey, 4096)) {
    aiopsInternalApiKey = directKey;
  } else if (env.MANAGEMENT_INTERNAL_AIOPS_TOKEN_FILE && isSafeText(env.MANAGEMENT_INTERNAL_AIOPS_TOKEN_FILE, 4096)) {
    try {
      const loaded = readSecretFile(env.MANAGEMENT_INTERNAL_AIOPS_TOKEN_FILE);
      if (loaded) aiopsInternalApiKey = loaded;
    } catch {
      /* fallback below */
    }
  }

  if (!aiopsInternalApiKey && env === process.env && cachedAiopsUpstream?.aiopsInternalApiKey) {
    aiopsInternalApiKey = cachedAiopsUpstream.aiopsInternalApiKey;
  }

  return Object.freeze({
    aiopsApiBaseUrl,
    ...(aiopsInternalApiKey ? { aiopsInternalApiKey } : {}),
  });
}
