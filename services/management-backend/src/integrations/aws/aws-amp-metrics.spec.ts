import { describe, expect, it, vi } from 'vitest';
import {
  buildQueries,
  classifyHealth,
  verifyRequiredMetrics,
} from '../../app/modules/onboarding/services/metric-verifier.service.js';
import type { AwsConfig } from '../../config/app.config.js';
import { AwsAmpMetricsAdapter } from './aws-amp-metrics.adapter.js';
import type { AwsClients } from './aws-client.factory.js';
import type { AwsContractBinding, BindingIdentity, MetricSpec } from './aws.port.js';
import type { AgentRelease } from './release-config.js';

const SERVER_ID = '11111111-1111-4111-8111-111111111111';
const ENROLLMENT_ID = '22222222-2222-4222-8222-222222222222';
const ACTIVATION_ID = '33333333-3333-4333-8333-333333333333';
const NODE_ID = 'mi-0123456789abcdef0';
const HASH = 'b'.repeat(64);
const REVISION = 'c'.repeat(64);

const CONFIG: AwsConfig = {
  region: 'ap-southeast-1',
  accountId: '123456789012',
  deploymentId: 'lab-20261118',
  owner: 'sre',
  roleName: 'InfraPulseRole',
  eligibility: 'eligible',
  namespace: 'InfraPulse',
  ampEndpoint: 'https://aps-workspaces.ap-southeast-1.amazonaws.com/workspaces/ws-12345678/',
  configDocument: 'InfraPulse-lab-20261118-Configure',
  configVersion: '1',
  cleanupDocument: 'InfraPulse-lab-20261118-Decommission',
  cleanupVersion: '1',
  remediateDocument: 'InfraPulse-lab-20261118-Remediate',
  bootstrapBucket: null,
  bootstrapUrlTtlSeconds: 1800,
  maxActiveNodes: 5,
  maxConcurrentOnboarding: 2,
  metricsIntervalSeconds: 60,
  activationTtlSeconds: 3600,
  configDeadlineSeconds: 1800,
  verifyDeadlineSeconds: 900,
};

const WIN_METRICS: MetricSpec[] = [
  {
    key: 'cpu_usage',
    group: 'cpu',
    namespace: 'InfraPulse',
    metricName: 'windows_cpu_time_total',
    resourceId: null,
    dimensions: [
      { name: 'ServerId', value: '${ServerId}' },
      { name: 'ManagedNodeId', value: '${ManagedNodeId}' },
      { name: 'EnrollmentId', value: '${EnrollmentId}' },
    ],
    statistic: 'Average',
    aggregation: [],
    unit: 'Percent',
    periodSeconds: 60,
    semantics: 'counter',
  },
  {
    key: 'mem_avail',
    group: 'memory',
    namespace: 'InfraPulse',
    metricName: 'windows_memory_available_bytes',
    resourceId: null,
    dimensions: [
      { name: 'ServerId', value: '${ServerId}' },
      { name: 'ManagedNodeId', value: '${ManagedNodeId}' },
      { name: 'EnrollmentId', value: '${EnrollmentId}' },
    ],
    statistic: 'Average',
    aggregation: [],
    unit: 'Bytes',
    periodSeconds: 60,
    semantics: 'gauge',
  },
  {
    key: 'disk_free',
    group: 'disk',
    namespace: 'InfraPulse',
    metricName: 'windows_logical_disk_free_bytes',
    resourceId: null,
    dimensions: [
      { name: 'ServerId', value: '${ServerId}' },
      { name: 'ManagedNodeId', value: '${ManagedNodeId}' },
      { name: 'EnrollmentId', value: '${EnrollmentId}' },
    ],
    statistic: 'Average',
    aggregation: [],
    unit: 'Bytes',
    periodSeconds: 60,
    semantics: 'gauge',
  },
  {
    key: 'net_rx',
    group: 'network',
    namespace: 'InfraPulse',
    metricName: 'windows_net_bytes_received_total',
    resourceId: null,
    dimensions: [
      { name: 'ServerId', value: '${ServerId}' },
      { name: 'ManagedNodeId', value: '${ManagedNodeId}' },
      { name: 'EnrollmentId', value: '${EnrollmentId}' },
    ],
    statistic: 'Sum',
    aggregation: [],
    unit: 'Bytes',
    periodSeconds: 60,
    semantics: 'counter',
  },
];

const RELEASE = {
  schemaVersion: 1,
  platforms: {
    windows: {
      revision: REVISION,
      parameter: { name: '/infrapulse/lab-20261118/presets/windows', version: 1, sha256: HASH },
      alloy: { version: '1.5.0' },
      configuration: { plugins: [{ plugin: 'windows', resources: [], measurements: [] }] },
      metrics: WIN_METRICS,
    },
  },
} as unknown as AgentRelease;

const CONTRACT: AwsContractBinding = {
  accountId: CONFIG.accountId,
  region: CONFIG.region,
  deploymentId: CONFIG.deploymentId,
  configDocument: CONFIG.configDocument,
  configVersion: CONFIG.configVersion,
  cleanupDocument: CONFIG.cleanupDocument,
  cleanupVersion: CONFIG.cleanupVersion,
  presets: [
    {
      platform: 'windows',
      name: '/infrapulse/lab-20261118/presets/windows',
      version: '1',
      hash: HASH,
      configurationVersion: REVISION,
      resources: [],
      metrics: WIN_METRICS,
    },
  ],
};

const BINDING: BindingIdentity = {
  serverId: SERVER_ID,
  enrollmentId: ENROLLMENT_ID,
  nodeId: NODE_ID,
  activationId: ACTIVATION_ID,
  generation: 1,
  platform: 'windows',
  accountId: CONFIG.accountId,
  region: CONFIG.region,
  presetHash: HASH,
  configStartedAt: new Date('2026-12-10T10:00:00.000Z'),
};

describe('AwsAmpMetricsAdapter & MetricVerifier', () => {
  it('queries AMP PromQL with Windows fallback selectors and deduplicates sorted points', async () => {
    const start = new Date('2026-12-10T10:00:00.000Z');
    const end = new Date('2026-12-10T10:05:00.000Z');
    const ampQueryRange = vi.fn(async () => [
      { timestampMs: +start + 120_000, value: 1 },
      { timestampMs: +start + 60_000, value: 1 },
      { timestampMs: +start + 60_000, value: 2 }, // duplicate timestamp ignored
    ]);
    const clients: AwsClients = {
      mutation: { send: vi.fn() },
      read: { send: vi.fn() },
      ampQueryRange,
    };

    const adapter = new AwsAmpMetricsAdapter(CONFIG, clients, RELEASE);
    const queries = buildQueries(CONTRACT, BINDING, []);
    const result = await adapter.readMetrics(queries, { start, end }, new AbortController().signal);

    expect(result.kind).toBe('Complete');
    if (result.kind !== 'Complete') return;
    expect(result.series).toHaveLength(4);
    expect(result.series[0].points).toHaveLength(2);
    expect(result.series[0].points[0].timestamp).toBe('2026-12-10T10:01:00.000Z');
    expect(result.series[0].points[1].timestamp).toBe('2026-12-10T10:02:00.000Z');

    const promqlCalls = ampQueryRange.mock.calls.map((c) => (c as unknown[])[0] as string);
    expect(promqlCalls.some((q) => q.includes('windows_os_physical_memory_free_bytes'))).toBe(true);
    expect(promqlCalls.some((q) => q.includes('windows_net_bytes_total'))).toBe(true);
  });

  it('returns Unavailable cleanly when AMP query client is not configured', async () => {
    const clients: AwsClients = {
      mutation: { send: vi.fn() },
      read: { send: vi.fn() },
    };
    const adapter = new AwsAmpMetricsAdapter(CONFIG, clients, RELEASE);
    const queries = buildQueries(CONTRACT, BINDING, []);
    const result = await adapter.readMetrics(
      queries,
      { start: new Date('2026-12-10T10:00:00.000Z'), end: new Date('2026-12-10T10:05:00.000Z') },
      new AbortController().signal,
    );
    expect(result).toEqual({ kind: 'Unavailable', code: 'dependency_unavailable' });
  });

  it('classifies monitoring health freshness windows accurately', () => {
    const now = new Date('2026-12-10T10:10:00.000Z');
    expect(
      classifyHealth({
        now,
        lastObservedSampleAt: new Date(+now - 120_000),
        lastSuccessfulQueryAt: now,
        queryStatus: 'Complete',
        bindingState: 'Active',
      }),
    ).toBe('Fresh');
    expect(
      classifyHealth({
        now,
        lastObservedSampleAt: new Date(+now - 600_000),
        lastSuccessfulQueryAt: now,
        queryStatus: 'Complete',
        bindingState: 'Active',
      }),
    ).toBe('Stale');
    expect(
      classifyHealth({
        now,
        lastObservedSampleAt: new Date(+now - 1_200_000),
        lastSuccessfulQueryAt: now,
        queryStatus: 'Complete',
        bindingState: 'Active',
      }),
    ).toBe('Offline');
    expect(
      classifyHealth({
        now,
        lastObservedSampleAt: new Date(+now - 60_000),
        lastSuccessfulQueryAt: now,
        queryStatus: 'Unavailable',
        bindingState: 'Active',
      }),
    ).toBe('Unknown');
    expect(verifyRequiredMetrics).toBeTypeOf('function');
  });
});
