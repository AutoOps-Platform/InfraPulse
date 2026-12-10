import { z } from 'zod';
import { isSafeText, parseStrictJson } from '../app/common/pagination.js';
import type { AgentRelease } from '../integrations/aws/release-config.js';
import {
  cacheAiopsUpstreamConfig,
  normalizeAiopsBaseUrl,
  resolveAiopsUpstreamConfig,
  type AiopsUpstreamConfig,
} from './aiops.config.js';
import { hasAwsEnv, validateAwsConfig, type AwsConfig } from './aws.config.js';
import { readSecretFile } from './secret-files.js';

export type { AgentRelease, PlatformRelease } from '../integrations/aws/release-config.js';
export { validateAwsConfig, type AwsConfig };
export { resolveAiopsUpstreamConfig, type AiopsUpstreamConfig };

export interface AgentAvailability {
  available: boolean;
  configurationVersion: string | null;
  reason: 'ready' | 'release_missing';
}

export function agentAvailability(
  release: AgentRelease,
  platform: 'linux' | 'windows',
): AgentAvailability {
  const target = release.platforms[platform];
  return target
    ? { available: true, configurationVersion: target.revision, reason: 'ready' }
    : { available: false, configurationVersion: null, reason: 'release_missing' };
}

export interface TrustEntry {
  readonly public_key_pem: string;
  readonly issuer: string;
  readonly audience: string;
  readonly subject?: string;
  readonly scopes?: readonly string[];
}

export type TrustMap = Readonly<Record<string, TrustEntry>>;

export interface ManagementConfig {
  readonly aws?: AwsConfig;
  readonly PORT: number;
  readonly MANAGEMENT_HOST_PORT: number;
  readonly MANAGEMENT_DATABASE_URL_FILE: string;
  readonly MANAGEMENT_ADMIN_TRUST_FILE: string;
  readonly MANAGEMENT_GRAFANA_CONTEXT: string;
  readonly MANAGEMENT_LOG_LEVEL: 'INFO' | 'WARN' | 'ERROR';
  readonly MANAGEMENT_REQUEST_RATE_PER_SECOND: number;
  readonly MANAGEMENT_REQUEST_BURST: number;
  readonly MANAGEMENT_DB_POOL_MAX: number;
  readonly MANAGEMENT_DB_POOL_TIMEOUT_MS: number;
  readonly MANAGEMENT_NONCE_MAX_ENTRIES: number;
  readonly databaseUrl: string;
  readonly adminTrust: TrustMap;
  readonly internalAiopsToken?: string;
  readonly aiopsApiBaseUrl: string;
  readonly aiopsInternalApiKey?: string;
}

const FORBIDDEN_RUNTIME_SECRET_ENV = [
  'MANAGEMENT_SERVICE_TRUST_FILE',
  'MANAGEMENT_MIGRATION_DATABASE_URL_FILE',
  'MANAGEMENT_BOOTSTRAP_DATABASE_URL_FILE',
  'MANAGEMENT_PUSH_DATABASE_URL_FILE',
  'PRISMA_PUSH_URL',
  'INFRAPULSE_ALERT_DATABASE_URL_FILE',
  'INFRAPULSE_GRAFANA_ADMIN_FILE',
  'INFRAPULSE_ASSERTION_KEY_FILE',
];

const safeString = (max = 4096) =>
  z.string().refine((v) => isSafeText(v, max), 'Unsafe control characters or length');

const envInt = (fallback: number, min: number, max: number) =>
  z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .refine((v) => Number.isInteger(v) && v >= min && v <= max)
    .default(fallback);

const ManagementEnvSchema = z.object({
  PORT: envInt(3000, 1, 65535),
  MANAGEMENT_HOST_PORT: envInt(3001, 1, 65535),
  MANAGEMENT_DATABASE_URL_FILE: safeString(),
  MANAGEMENT_ADMIN_TRUST_FILE: safeString(),
  MANAGEMENT_GRAFANA_CONTEXT: safeString(),
  MANAGEMENT_LOG_LEVEL: z.enum(['INFO', 'WARN', 'ERROR']).default('INFO'),
  MANAGEMENT_REQUEST_RATE_PER_SECOND: z
    .string()
    .regex(/^\d+(?:\.\d+)?$/)
    .transform(Number)
    .refine((v) => Number.isFinite(v) && v > 0 && v <= 1000)
    .default(20),
  MANAGEMENT_REQUEST_BURST: envInt(40, 1, 10_000),
  MANAGEMENT_DB_POOL_MAX: envInt(10, 1, 64),
  MANAGEMENT_DB_POOL_TIMEOUT_MS: envInt(1000, 1, 1000),
  MANAGEMENT_NONCE_MAX_ENTRIES: envInt(20_000, 1, 20_000),
  MANAGEMENT_INTERNAL_AIOPS_TOKEN_FILE: safeString().optional(),
  AIOPS_API_BASE_URL: z.string().optional(),
  AIOPS_INTERNAL_API_KEY: z.string().optional(),
});

const TrustEntrySchema = z
  .object({
    public_key_pem: z
      .string()
      .regex(/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----\r?\n?$/),
    issuer: safeString(),
    audience: safeString(),
    subject: safeString().optional(),
    scopes: z.array(safeString()).optional(),
  })
  .strict();

function parseTrustFile(path: string): TrustMap {
  const parsed = parseStrictJson(Buffer.from(readSecretFile(path)));
  const validated = z
    .record(z.string().regex(/^[A-Za-z0-9._-]{1,64}$/), TrustEntrySchema)
    .refine((obj) => {
      const len = Object.keys(obj).length;
      return len >= 1 && len <= 8;
    })
    .parse(parsed);

  const frozen: Record<string, TrustEntry> = Object.create(null) as Record<string, TrustEntry>;
  for (const [kid, entry] of Object.entries(validated)) {
    frozen[kid] = Object.freeze({
      ...entry,
      ...(entry.scopes ? { scopes: Object.freeze([...entry.scopes]) } : {}),
    });
  }
  return Object.freeze(frozen);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ManagementConfig {
  const aws = hasAwsEnv(env) ? validateAwsConfig(env) : undefined;

  try {
    const parsed = ManagementEnvSchema.parse(env);

    if (
      aws &&
      (parsed.MANAGEMENT_DATABASE_URL_FILE !== '/run/secrets/management-db-url' ||
        parsed.MANAGEMENT_ADMIN_TRUST_FILE !== '/run/secrets/assertion-trust' ||
        FORBIDDEN_RUNTIME_SECRET_ENV.some((key) => env[key] !== undefined))
    ) {
      throw new Error('Forbidden runtime secret configuration.');
    }

    const databaseUrl = readSecretFile(parsed.MANAGEMENT_DATABASE_URL_FILE);
    if (!databaseUrl) throw new Error('Empty database URL.');

    let internalAiopsToken: string | undefined;
    if (parsed.MANAGEMENT_INTERNAL_AIOPS_TOKEN_FILE !== undefined) {
      if (aws && parsed.MANAGEMENT_INTERNAL_AIOPS_TOKEN_FILE !== '/run/secrets/aiops-internal-token') {
        throw new Error('Unexpected AIOPS secret path.');
      }
      internalAiopsToken = readSecretFile(parsed.MANAGEMENT_INTERNAL_AIOPS_TOKEN_FILE);
      if (!internalAiopsToken) throw new Error('Empty internal AIOps token.');
    }

    const aiopsApiBaseUrl = normalizeAiopsBaseUrl(parsed.AIOPS_API_BASE_URL);
    const directKey = parsed.AIOPS_INTERNAL_API_KEY?.trim();
    if (directKey && !isSafeText(directKey, 4096)) throw new Error('Invalid AIOPS_INTERNAL_API_KEY');
    const aiopsInternalApiKey = directKey || internalAiopsToken;

    cacheAiopsUpstreamConfig({
      aiopsApiBaseUrl,
      ...(aiopsInternalApiKey ? { aiopsInternalApiKey } : {}),
    });

    return Object.freeze({
      ...(aws ? { aws } : {}),
      ...(internalAiopsToken ? { internalAiopsToken } : {}),
      aiopsApiBaseUrl,
      ...(aiopsInternalApiKey ? { aiopsInternalApiKey } : {}),
      PORT: parsed.PORT,
      MANAGEMENT_HOST_PORT: parsed.MANAGEMENT_HOST_PORT,
      MANAGEMENT_DATABASE_URL_FILE: parsed.MANAGEMENT_DATABASE_URL_FILE,
      MANAGEMENT_ADMIN_TRUST_FILE: parsed.MANAGEMENT_ADMIN_TRUST_FILE,
      MANAGEMENT_GRAFANA_CONTEXT: parsed.MANAGEMENT_GRAFANA_CONTEXT,
      MANAGEMENT_LOG_LEVEL: parsed.MANAGEMENT_LOG_LEVEL,
      MANAGEMENT_REQUEST_RATE_PER_SECOND: parsed.MANAGEMENT_REQUEST_RATE_PER_SECOND,
      MANAGEMENT_REQUEST_BURST: parsed.MANAGEMENT_REQUEST_BURST,
      MANAGEMENT_DB_POOL_MAX: parsed.MANAGEMENT_DB_POOL_MAX,
      MANAGEMENT_DB_POOL_TIMEOUT_MS: parsed.MANAGEMENT_DB_POOL_TIMEOUT_MS,
      MANAGEMENT_NONCE_MAX_ENTRIES: parsed.MANAGEMENT_NONCE_MAX_ENTRIES,
      databaseUrl,
      adminTrust: parseTrustFile(parsed.MANAGEMENT_ADMIN_TRUST_FILE),
    });
  } catch {
    throw new Error('Invalid management configuration.');
  }
}
