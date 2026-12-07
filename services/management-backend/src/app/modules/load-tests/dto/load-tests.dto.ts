import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
} from 'class-validator';
import type { LoadTestRun } from '../../../../generated/prisma/client.js';
import type { LoadTestWorkerResult } from '../../../../integrations/aws/load-test-lambda.adapter.js';

export const LOAD_TEST_ENGINES = ['k6', 'locust'] as const;
export type LoadTestEngine = (typeof LOAD_TEST_ENGINES)[number];

export const LOAD_TEST_STATUSES = [
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
] as const;
export type LoadTestStatus = (typeof LOAD_TEST_STATUSES)[number];

export const DEFAULT_K6_SCRIPT = `import http from 'k6/http';
import { check, sleep } from 'k6';

export default function () {
  const res = http.get(__ENV.TARGET_URL, { timeout: '15s' });
  check(res, {
    'status is 2xx or 3xx': (r) => r.status >= 200 && r.status < 400,
  });
  sleep(0.2);
}
`;

export const DEFAULT_LOCUST_SCRIPT = `import os
from locust import HttpUser, task, between


class InfraPulseUser(HttpUser):
    wait_time = between(0.1, 0.4)

    @task
    def get_target(self):
        path = os.environ.get("TARGET_PATH", "/")
        with self.client.get(path, catch_response=True, timeout=15) as resp:
            if 200 <= resp.status_code < 400:
                resp.success()
            else:
                resp.failure(f"HTTP {resp.status_code}")
`;

export function defaultScriptForEngine(engine: LoadTestEngine): string {
  return engine === 'k6' ? DEFAULT_K6_SCRIPT : DEFAULT_LOCUST_SCRIPT;
}

export class CreateLoadTestRunDto {
  @ApiProperty({ maxLength: 128 })
  @IsString()
  @Length(1, 128)
  name!: string;

  @ApiProperty({ enum: LOAD_TEST_ENGINES })
  @IsString()
  @IsIn(LOAD_TEST_ENGINES)
  engine!: LoadTestEngine;

  @ApiProperty({ maxLength: 512 })
  @IsString()
  @Length(8, 512)
  targetUrl!: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  targetServerId?: string | null;

  @ApiProperty({ minimum: 1, maximum: 500, default: 20 })
  @IsInt()
  @Min(1)
  @Max(500)
  concurrency!: number;

  @ApiProperty({ minimum: 5, maximum: 780, default: 60 })
  @IsInt()
  @Min(5)
  @Max(780)
  durationSeconds!: number;

  @ApiPropertyOptional({ minimum: 0, maximum: 120, default: 5 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(120)
  rampUpSeconds?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 10, default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10)
  workerCount?: number;

  @ApiPropertyOptional({ maxLength: 65536 })
  @IsOptional()
  @IsString()
  @Length(0, 65536)
  script?: string;
}

export interface MergedLoadTestSummary {
  completeness: 'complete' | 'partial';
  workersReported: number;
  workerCount: number;
  requestedConcurrency: number;
  achievedConcurrency: number | null;
  requestCount: number | null;
  throughputRps: number | null;
  successfulRequests: number | null;
  failedRequests: number | null;
  successRate: number | null;
  errorRate: number | null;
  latency: {
    averageMs: number | null;
    p50Ms: number | null;
    p90Ms: number | null;
    p95Ms: number | null;
    p99Ms: number | null;
    maxMs: number | null;
  };
  http: {
    statusDistribution: Record<string, number> | null;
    http2xx: number | null;
    http3xx: number | null;
    http4xx: number | null;
    http5xx: number | null;
  };
  checks: {
    passed: number | null;
    failed: number | null;
    passRate: number | null;
  };
}

export class LoadTestRunDto {
  @ApiProperty({ format: 'uuid' }) readonly id!: string;
  @ApiProperty() readonly name!: string;
  @ApiProperty({ enum: LOAD_TEST_ENGINES }) readonly engine!: string;
  @ApiProperty() readonly targetUrl!: string;
  @ApiProperty({ type: String, nullable: true }) readonly targetServerId!: string | null;
  @ApiProperty({ type: String, nullable: true }) readonly targetServerName!: string | null;
  @ApiProperty({ enum: LOAD_TEST_STATUSES }) readonly status!: string;
  @ApiProperty() readonly concurrency!: number;
  @ApiProperty() readonly durationSeconds!: number;
  @ApiProperty() readonly rampUpSeconds!: number;
  @ApiProperty() readonly workerCount!: number;
  @ApiProperty() readonly customScript!: boolean;
  @ApiProperty({ type: Object, nullable: true }) readonly resultSummary!: MergedLoadTestSummary | null;
  @ApiProperty({ type: Array }) readonly workerResults!: LoadTestWorkerResult[];
  @ApiProperty({ type: String, nullable: true }) readonly errorMessage!: string | null;
  @ApiProperty() readonly createdBy!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) readonly cancelRequestedAt!: string | null;
  @ApiProperty({ format: 'date-time' }) readonly startedAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) readonly finishedAt!: string | null;
  @ApiProperty({ format: 'date-time' }) readonly createdAt!: string;
  @ApiProperty({ format: 'date-time' }) readonly updatedAt!: string;
}

export interface LoadTestRunListResponse {
  items: LoadTestRunDto[];
  executorConfigured: boolean;
  summary: {
    total: number;
    running: number;
    completed: number;
    failed: number;
    cancelled: number;
  };
}

function sumKnown(values: ReadonlyArray<number | null | undefined>): number | null {
  const known = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (known.length === 0) return null;
  return known.reduce((acc, v) => acc + v, 0);
}

function maxKnown(values: ReadonlyArray<number | null | undefined>): number | null {
  const known = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (known.length === 0) return null;
  return Math.max(...known);
}

function weightedAverage(
  workers: readonly LoadTestWorkerResult[],
  readMetric: (w: LoadTestWorkerResult) => number | null,
): number | null {
  let weighted = 0;
  let totalWeight = 0;
  for (const w of workers) {
    const val = readMetric(w);
    const weight = w.traffic?.requestCount ?? 0;
    if (val !== null && Number.isFinite(val) && weight > 0) {
      weighted += val * weight;
      totalWeight += weight;
    }
  }
  if (totalWeight > 0) return Math.round((weighted / totalWeight) * 100) / 100;
  const fallback = workers
    .map(readMetric)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  if (fallback.length === 0) return null;
  return Math.round((fallback.reduce((a, b) => a + b, 0) / fallback.length) * 100) / 100;
}

export function mergeWorkerResults(
  workers: readonly LoadTestWorkerResult[],
  expectedWorkers: number,
  requestedConcurrency: number,
): { status: LoadTestStatus; summary: MergedLoadTestSummary; errorMessage: string | null } {
  const requestCount = sumKnown(workers.map((w) => w.traffic?.requestCount));
  const rawRps = sumKnown(workers.map((w) => w.traffic?.throughputRps));
  const throughputRps = rawRps !== null ? Math.round(rawRps * 1000) / 1000 : null;
  const successfulRequests = sumKnown(workers.map((w) => w.successFailure?.successfulRequests));
  const failedRequests = sumKnown(workers.map((w) => w.successFailure?.failedRequests));

  let errorRate: number | null = null;
  let successRate: number | null = null;
  if (requestCount !== null && requestCount > 0 && failedRequests !== null) {
    errorRate = Math.round((failedRequests / requestCount) * 1_000_000) / 1_000_000;
    successRate = Math.round(Math.max(0, 1 - errorRate) * 1_000_000) / 1_000_000;
  } else if (requestCount === 0) {
    errorRate = 0;
    successRate = 1;
  }

  const mergedStatusDist: Record<string, number> = {};
  let hasDist = false;
  for (const w of workers) {
    const dist = w.http?.statusDistribution;
    if (!dist) continue;
    hasDist = true;
    for (const [code, count] of Object.entries(dist)) {
      mergedStatusDist[code] = (mergedStatusDist[code] ?? 0) + count;
    }
  }

  const checksPassed = sumKnown(workers.map((w) => w.checks?.passed));
  const checksFailed = sumKnown(workers.map((w) => w.checks?.failed));
  const checksTotal = (checksPassed ?? 0) + (checksFailed ?? 0);
  const checksPassRate =
    checksTotal > 0 && checksPassed !== null
      ? Math.round((checksPassed / checksTotal) * 1_000_000) / 1_000_000
      : null;

  const statuses = workers.map((w) => w.status);
  let status: LoadTestStatus = 'COMPLETED';
  if (statuses.some((s) => s === 'CANCELLED')) {
    status = 'CANCELLED';
  } else if (statuses.some((s) => s === 'TIMED_OUT') || workers.length < expectedWorkers) {
    status = 'TIMED_OUT';
  } else if (statuses.some((s) => s === 'FAILED')) {
    status = 'FAILED';
  }

  const errors = workers
    .map((w) => w.errorMessage)
    .filter((m): m is string => Boolean(m && m.trim()));
  const errorMessage = errors.length > 0 ? errors.join(' | ').slice(0, 1000) : null;

  const completeness: 'complete' | 'partial' =
    status === 'COMPLETED' &&
    workers.length === expectedWorkers &&
    workers.every((w) => w.completeness === 'complete')
      ? 'complete'
      : 'partial';

  const summary: MergedLoadTestSummary = {
    completeness,
    workersReported: workers.length,
    workerCount: expectedWorkers,
    requestedConcurrency,
    achievedConcurrency: sumKnown(workers.map((w) => w.load?.achievedConcurrency)),
    requestCount,
    throughputRps,
    successfulRequests,
    failedRequests,
    successRate,
    errorRate,
    latency: {
      averageMs: weightedAverage(workers, (w) => w.latency?.averageMs ?? null),
      p50Ms: weightedAverage(workers, (w) => w.latency?.p50Ms ?? null),
      p90Ms: maxKnown(workers.map((w) => w.latency?.p90Ms)),
      p95Ms: maxKnown(workers.map((w) => w.latency?.p95Ms)),
      p99Ms: maxKnown(workers.map((w) => w.latency?.p99Ms)),
      maxMs: maxKnown(workers.map((w) => w.latency?.maxMs)),
    },
    http: {
      statusDistribution: hasDist ? mergedStatusDist : null,
      http2xx: sumKnown(workers.map((w) => w.http?.http2xx)),
      http3xx: sumKnown(workers.map((w) => w.http?.http3xx)),
      http4xx: sumKnown(workers.map((w) => w.http?.http4xx)),
      http5xx: sumKnown(workers.map((w) => w.http?.http5xx)),
    },
    checks: {
      passed: checksPassed,
      failed: checksFailed,
      passRate: checksPassRate,
    },
  };

  return { status, summary, errorMessage };
}

export function loadTestRunDto(row: LoadTestRun): LoadTestRunDto {
  return {
    id: row.id,
    name: row.name,
    engine: row.engine,
    targetUrl: row.target_url,
    targetServerId: row.target_server_id,
    targetServerName: row.target_server_name,
    status: row.status,
    concurrency: row.concurrency,
    durationSeconds: row.duration_seconds,
    rampUpSeconds: row.ramp_up_seconds,
    workerCount: row.worker_count,
    customScript: row.custom_script,
    resultSummary: (row.result_summary as MergedLoadTestSummary | null) ?? null,
    workerResults: Array.isArray(row.worker_results)
      ? (row.worker_results as unknown as LoadTestWorkerResult[])
      : [],
    errorMessage: row.error_message,
    createdBy: row.created_by,
    cancelRequestedAt: row.cancel_requested_at ? row.cancel_requested_at.toISOString() : null,
    startedAt: row.started_at.toISOString(),
    finishedAt: row.finished_at ? row.finished_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
