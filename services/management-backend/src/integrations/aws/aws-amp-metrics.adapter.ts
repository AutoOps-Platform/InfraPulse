import {
  buildQueries,
  sameDimensionNames,
} from '../../app/modules/onboarding/services/metric-verifier.service.js';
import type { AwsConfig } from '../../config/app.config.js';
import { fail, isValidDate, toErrorCode, withScope, type AwsClients } from './aws-client.factory.js';
import type { MetricQuery, MetricReadResult, MetricSeries, TimeWindow } from './aws.port.js';
import type { AgentRelease } from './release-config.js';

function buildPromql(metricName: string, binding: MetricQuery['binding']): string {
  const sel = `server_id="${binding.serverId}",managed_node_id="${binding.nodeId}",enrollment_id="${binding.enrollmentId}"`;
  if (metricName === 'windows_memory_available_bytes') {
    return `count(windows_memory_available_bytes{${sel}} or windows_os_physical_memory_free_bytes{${sel}} or windows_memory_physical_free_bytes{${sel}})`;
  }
  if (metricName === 'windows_net_bytes_received_total') {
    return `count(windows_net_bytes_received_total{${sel}} or windows_net_bytes_total{${sel}})`;
  }
  return `count(${metricName}{${sel}})`;
}

export class AwsAmpMetricsAdapter {
  constructor(
    private readonly config: AwsConfig,
    private readonly clients: AwsClients,
    private readonly release: AgentRelease,
  ) {}

  readonly readMetrics = async (
    queries: MetricQuery[],
    window: TimeWindow,
    signal: AbortSignal,
  ): Promise<MetricReadResult> => {
    try {
      return await withScope(signal, 10_000, async (s) => {
        if (
          !queries.length ||
          queries.length > 100 ||
          !isValidDate(window.start) ||
          !isValidDate(window.end) ||
          +window.end <= +window.start ||
          +window.end - +window.start > 900_000 ||
          new Set(queries.map((q) => q.id)).size !== queries.length
        ) {
          fail('invalid_input');
        }

        const ampQuery = this.clients.ampQueryRange;
        if (!ampQuery) fail('dependency_unavailable');

        const resolved = queries.map((q) => {
          const p = this.release.platforms[q.binding.platform];
          if (!p) return fail('invalid_input');
          const resources = p.configuration.plugins.flatMap((pl) => pl.resources);
          const contract = {
            accountId: this.config.accountId,
            region: this.config.region,
            deploymentId: this.config.deploymentId,
            configDocument: this.config.configDocument,
            configVersion: this.config.configVersion,
            cleanupDocument: this.config.cleanupDocument,
            cleanupVersion: this.config.cleanupVersion,
            presets: [
              {
                platform: q.binding.platform,
                name: p.parameter.name,
                version: String(p.parameter.version),
                hash: p.parameter.sha256,
                configurationVersion: p.revision,
                resources,
                metrics: p.metrics,
              },
            ],
          };
          const exactQuery = buildQueries(contract, q.binding, resources).find(
            (x) => x.key === q.key,
          );
          const spec = p.metrics.find((m) => m.key === q.key);
          const identityOk = ['ServerId', 'ManagedNodeId', 'EnrollmentId'].every((name) => {
            const expectedDim = exactQuery?.dimensions.find((d) => d.name === name);
            const actualDim = q.dimensions.find((d) => d.name === name);
            return expectedDim && actualDim && actualDim.value === expectedDim.value;
          });
          if (
            !/^[a-z][A-Za-z0-9_]{0,63}$/.test(q.id) ||
            !spec ||
            !exactQuery ||
            !identityOk ||
            !sameDimensionNames(q.dimensions, exactQuery.dimensions)
          ) {
            fail('invalid_input');
          }
          return spec;
        });

        const alignedStart = Math.floor(+window.start / 60_000) * 60_000;
        const startSec = Math.floor(alignedStart / 1000);
        const endSec = Math.floor(+window.end / 1000);

        const results = await Promise.all(
          queries.map((q, i) =>
            ampQuery(buildPromql(resolved[i].metricName, q.binding), startSec, endSec, 60, s),
          ),
        );

        const series: MetricSeries[] = queries.map((q, i) => {
          const seenTs = new Set<number>();
          const points: MetricSeries['points'] = [];
          for (const pt of results[i]) {
            if (
              pt.timestampMs < alignedStart ||
              pt.timestampMs >= +window.end ||
              !Number.isFinite(pt.value) ||
              seenTs.has(pt.timestampMs)
            ) {
              continue;
            }
            seenTs.add(pt.timestampMs);
            points.push({ timestamp: new Date(pt.timestampMs).toISOString(), value: pt.value });
          }
          points.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
          return { id: q.id, dimensions: q.dimensions, points };
        });

        return { kind: 'Complete', series };
      });
    } catch (e) {
      return { kind: 'Unavailable', code: toErrorCode(e) };
    }
  };
}
