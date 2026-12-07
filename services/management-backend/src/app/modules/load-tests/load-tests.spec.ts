import { describe, expect, it, vi } from 'vitest';
import type {
  LoadTestExecutorPort,
  LoadTestWorkerPayload,
  LoadTestWorkerResult,
} from '../../../integrations/aws/load-test-lambda.adapter.js';
import { mergeWorkerResults } from './dto/load-tests.dto.js';
import { LoadTestsService } from './services/load-tests.service.js';

function makeWorker(idx: number, reqs: number, failed: number, p95: number): LoadTestWorkerResult {
  return {
    runId: '11111111-1111-4111-8111-111111111111',
    workerIndex: idx,
    engine: 'k6',
    status: 'COMPLETED',
    completeness: 'complete',
    startedAt: '2026-12-05T15:00:00Z',
    finishedAt: '2026-12-05T15:00:10Z',
    durationMs: 10000,
    errorMessage: null,
    load: { requestedConcurrency: 15, achievedConcurrency: 15, iterations: reqs },
    traffic: { requestCount: reqs, throughputRps: reqs / 10 },
    successFailure: {
      successfulRequests: reqs - failed,
      failedRequests: failed,
      successRate: (reqs - failed) / reqs,
      errorRate: failed / reqs,
    },
    latency: { averageMs: 30 + idx * 10, p50Ms: 25, p90Ms: 60, p95Ms: p95, p99Ms: p95 + 20, maxMs: 200 },
    http: { statusDistribution: { '200': reqs - failed, '500': failed }, http2xx: reqs - failed, http3xx: 0, http4xx: 0, http5xx: failed },
    checks: { passed: reqs - failed, failed, passRate: (reqs - failed) / reqs },
  };
}

describe('LoadTestsService & multi-worker result merging', () => {
  it('merges multi-worker summaries deterministically', () => {
    const merged = mergeWorkerResults([makeWorker(0, 100, 2, 80), makeWorker(1, 300, 6, 120)], 2, 30);
    expect(merged.status).toBe('COMPLETED');
    expect(merged.summary.completeness).toBe('complete');
    expect(merged.summary.requestCount).toBe(400);
    expect(merged.summary.throughputRps).toBe(40);
    expect(merged.summary.failedRequests).toBe(8);
    expect(merged.summary.errorRate).toBe(0.02);
    expect(merged.summary.latency.p95Ms).toBe(120);
    expect(merged.summary.latency.averageMs).toBe(37.5);
    expect(merged.summary.http.http2xx).toBe(392);
    expect(merged.summary.http.http5xx).toBe(8);
  });

  it('fans out parallel Lambda invocations across workers and blocks SSRF targets', async () => {
    const invoked: LoadTestWorkerPayload[] = [];
    const scripts: Array<{ key: string; body: string }> = [];
    const executor: LoadTestExecutorPort = {
      isConfigured: true,
      bucket: 'infrapulse-lab-20261118-load-tests-491333778094',
      functionName: 'infrapulse-lab-20261118-load-tester',
      putScript: async (key, body) => {
        scripts.push({ key, body });
      },
      invokeWorker: async (payload) => {
        invoked.push(payload);
      },
      readWorkerResult: async () => null,
      writeCancelMarker: async () => undefined,
    };

    const rows = new Map<string, Record<string, unknown>>();
    const prisma = {
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}),
    };
    const repo = {
      create: async (_tx: unknown, data: Record<string, unknown>) => {
        rows.set(String(data.id), { ...data, worker_results: [], result_summary: null, error_message: null, cancel_requested_at: null, finished_at: null });
        return rows.get(String(data.id));
      },
      update: async (_tx: unknown, id: string, data: Record<string, unknown>) => {
        const cur = rows.get(id)!;
        const next = { ...cur, ...data };
        rows.set(id, next);
        return next;
      },
      findById: async (_tx: unknown, id: string) => rows.get(id) ?? null,
      list: async () => [...rows.values()],
      delete: async (_tx: unknown, id: string) => {
        const cur = rows.get(id);
        rows.delete(id);
        return cur;
      },
    };
    const audit = { append: vi.fn(async () => undefined) };

    const service = new LoadTestsService(prisma as never, repo as never, audit as never, executor);
    const actor = { kind: 'user' as const, issuer: 'grafana', subject: 'admin', context: 'lab', role: 'Admin' as const, display: 'admin' };

    // SSRF guard must reject metadata / loopback URLs
    await expect(
      service.createRun(
        {
          name: 'ssrf-check',
          engine: 'k6',
          targetUrl: 'http://169.254.169.254/latest/meta-data/',
          concurrency: 10,
          durationSeconds: 10,
        },
        actor,
        '22222222-2222-4222-8222-222222222222',
      ),
    ).rejects.toThrow();

    // Valid fan-out of 25 VUs across 2 workers => [13, 12]
    const created = await service.createRun(
      {
        name: 'nginx-smoke',
        engine: 'k6',
        targetUrl: 'https://infrapulse.hacmieu.com/api/health',
        concurrency: 25,
        durationSeconds: 30,
        workerCount: 2,
      },
      actor,
      '33333333-3333-4333-8333-333333333333',
    );
    expect(created.status).toBe('RUNNING');
    expect(scripts).toHaveLength(1);
    expect(invoked).toHaveLength(2);
    expect(invoked.map((p) => p.concurrency)).toEqual([13, 12]);
    expect(audit.append).toHaveBeenCalledTimes(1);
  });
});
