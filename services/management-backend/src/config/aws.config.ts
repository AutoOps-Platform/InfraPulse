import { z } from 'zod';

const BLOCKED_AWS_ENV = new Set([
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_REGION_ENDPOINT',
]);

const positiveIntString = (min: number, max: number) =>
  z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .refine((v) => Number.isSafeInteger(v) && v >= min && v <= max);

const AwsEnvSchema = z.object({
  AWS_REGION: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/),
  INFRAPULSE_AWS_ACCOUNT_ID: z.string().regex(/^\d{12}$/),
  INFRAPULSE_DEPLOYMENT_ID: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  INFRAPULSE_OWNER: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  INFRAPULSE_HYBRID_ROLE_NAME: z.string().regex(/^[A-Za-z0-9+=,.@_-]{1,64}$/),
  INFRAPULSE_ELIGIBILITY_VALUE: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  INFRAPULSE_METRIC_NAMESPACE: z.string().min(1).max(128),
  INFRAPULSE_CONFIG_DOCUMENT_NAME: z.string().regex(/^[A-Za-z0-9._-]{3,128}$/).optional(),
  INFRAPULSE_CONFIG_DOCUMENT_VERSION: z.string().regex(/^[1-9]\d{0,9}$/).optional(),
  INFRAPULSE_DECOMMISSION_DOCUMENT_NAME: z.string().regex(/^[A-Za-z0-9._-]{3,128}$/).optional(),
  INFRAPULSE_DECOMMISSION_DOCUMENT_VERSION: z.string().regex(/^[1-9]\d{0,9}$/).optional(),
  INFRAPULSE_REMEDIATE_DOCUMENT_NAME: z.string().regex(/^[A-Za-z0-9._-]{3,128}$/).optional(),
  INFRAPULSE_BOOTSTRAP_BUCKET: z.string().regex(/^[a-z0-9.-]{3,63}$/).optional(),
  INFRAPULSE_AMP_ENDPOINT: z
    .string()
    .regex(/^https:\/\/aps-workspaces\.[a-z0-9-]+\.amazonaws\.com\/workspaces\/ws-[a-z0-9-]{8,64}\/$/)
    .optional(),
  INFRAPULSE_BOOTSTRAP_URL_TTL_SECONDS: positiveIntString(60, 1800).optional(),
  INFRAPULSE_MAX_ACTIVE_NODES: positiveIntString(1, 50).optional(),
  INFRAPULSE_MAX_CONCURRENT_ONBOARDING: positiveIntString(1, 10).optional(),
});

export interface AwsConfig {
  readonly region: string;
  readonly accountId: string;
  readonly deploymentId: string;
  readonly owner: string;
  readonly roleName: string;
  readonly eligibility: string;
  readonly namespace: string;
  readonly ampEndpoint: string | null;
  readonly configDocument: string;
  readonly configVersion: string | null;
  readonly cleanupDocument: string;
  readonly cleanupVersion: string | null;
  readonly remediateDocument: string;
  readonly bootstrapBucket: string | null;
  readonly bootstrapUrlTtlSeconds: number;
  readonly maxActiveNodes: number;
  readonly maxConcurrentOnboarding: number;
  readonly metricsIntervalSeconds: 60;
  readonly activationTtlSeconds: 3600;
  readonly configDeadlineSeconds: 1800;
  readonly verifyDeadlineSeconds: 900;
}

const AWS_TRIGGER_PREFIXES = [
  'AWS_REGION',
  'INFRAPULSE_AWS_ACCOUNT_ID',
  'INFRAPULSE_DEPLOYMENT_ID',
  'INFRAPULSE_OWNER',
  'INFRAPULSE_HYBRID_ROLE_NAME',
  'INFRAPULSE_ELIGIBILITY_VALUE',
  'INFRAPULSE_METRIC_NAMESPACE',
  'INFRAPULSE_CONFIG_DOCUMENT',
  'INFRAPULSE_DECOMMISSION_DOCUMENT',
  'INFRAPULSE_LINUX_PRESET',
  'INFRAPULSE_WINDOWS_PRESET',
  'INFRAPULSE_MAX_ACTIVE_NODES',
  'INFRAPULSE_MAX_CONCURRENT_ONBOARDING',
];

export function hasAwsEnv(env: NodeJS.ProcessEnv): boolean {
  return Object.keys(env).some(
    (key) => env[key] !== undefined && AWS_TRIGGER_PREFIXES.some((prefix) => key.startsWith(prefix)),
  );
}

export function validateAwsConfig(env: NodeJS.ProcessEnv): AwsConfig {
  for (const key of Object.keys(env)) {
    if (env[key] !== undefined && (BLOCKED_AWS_ENV.has(key) || /^AWS_ENDPOINT_URL(?:_|$)/.test(key))) {
      throw new Error('Invalid AWS configuration.');
    }
  }

  const parsed = AwsEnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error('Invalid AWS configuration.');
  }
  const d = parsed.data;
  const checkVersion = (v?: string): string | null =>
    v !== undefined && Number(v) <= 2_147_483_647 ? v : v === undefined ? null : (() => { throw new Error('Invalid AWS configuration.'); })();

  return Object.freeze({
    region: d.AWS_REGION,
    accountId: d.INFRAPULSE_AWS_ACCOUNT_ID,
    deploymentId: d.INFRAPULSE_DEPLOYMENT_ID,
    owner: d.INFRAPULSE_OWNER,
    roleName: d.INFRAPULSE_HYBRID_ROLE_NAME,
    eligibility: d.INFRAPULSE_ELIGIBILITY_VALUE,
    namespace: d.INFRAPULSE_METRIC_NAMESPACE,
    ampEndpoint: d.INFRAPULSE_AMP_ENDPOINT ?? null,
    configDocument: d.INFRAPULSE_CONFIG_DOCUMENT_NAME ?? `InfraPulse-${d.INFRAPULSE_DEPLOYMENT_ID}-Configure`,
    configVersion: checkVersion(d.INFRAPULSE_CONFIG_DOCUMENT_VERSION),
    cleanupDocument: d.INFRAPULSE_DECOMMISSION_DOCUMENT_NAME ?? `InfraPulse-${d.INFRAPULSE_DEPLOYMENT_ID}-Decommission`,
    cleanupVersion: checkVersion(d.INFRAPULSE_DECOMMISSION_DOCUMENT_VERSION),
    remediateDocument: d.INFRAPULSE_REMEDIATE_DOCUMENT_NAME ?? `InfraPulse-${d.INFRAPULSE_DEPLOYMENT_ID}-Remediate`,
    bootstrapBucket: d.INFRAPULSE_BOOTSTRAP_BUCKET ?? null,
    bootstrapUrlTtlSeconds: d.INFRAPULSE_BOOTSTRAP_URL_TTL_SECONDS ?? 1800,
    maxActiveNodes: d.INFRAPULSE_MAX_ACTIVE_NODES ?? 5,
    maxConcurrentOnboarding: d.INFRAPULSE_MAX_CONCURRENT_ONBOARDING ?? 2,
    metricsIntervalSeconds: 60,
    activationTtlSeconds: 3600,
    configDeadlineSeconds: 1800,
    verifyDeadlineSeconds: 900,
  });
}
