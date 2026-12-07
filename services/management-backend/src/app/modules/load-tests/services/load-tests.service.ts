import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { Inject, Injectable, Optional } from '@nestjs/common';
import type { LoadTestRun, Prisma } from '../../../../generated/prisma/client.js';
import {
  LOAD_TEST_EXECUTOR,
  type LoadTestExecutorPort,
  type LoadTestWorkerResult,
} from '../../../../integrations/aws/load-test-lambda.adapter.js';
import { ApiError } from '../../../common/errors.js';
import { inventoryId } from '../../../common/pagination.js';
import { PrismaService, throwDatabaseError } from '../../../prisma/prisma.service.js';
import { AuditService } from '../../audit/services/audit.service.js';
import type { UserPrincipal } from '../../auth/guards/auth.guard.js';
import {
  defaultScriptForEngine,
  LOAD_TEST_ENGINES,
  LOAD_TEST_STATUSES,
  loadTestRunDto,
  mergeWorkerResults,
  type CreateLoadTestRunDto,
  type LoadTestRunDto,
  type LoadTestRunListResponse,
} from '../dto/load-tests.dto.js';
import { LoadTestsRepository } from '../repositories/load-tests.repository.js';

const ALLOWED_LIST_FILTERS = new Set(['limit', 'status', 'engine', 'server_id']);
const BLOCKED_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '0.0.0.0',
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.aws.internal',
]);

function validatePublicHttpUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new ApiError('invalid_request');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ApiError('invalid_request');
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || BLOCKED_HOSTS.has(host) || host.endsWith('.localhost')) {
    throw new ApiError('invalid_request');
  }
  if (isIP(host) === 4) {
    const parts = host.split('.').map(Number);
    if (parts[0] === 127 || parts[0] === 0 || (parts[0] === 169 && parts[1] === 254)) {
      throw new ApiError('invalid_request');
    }
  }
  return parsed.toString();
}

function splitConcurrency(total: number, workers: number): number[] {
  const base = Math.floor(total / workers);
  const remainder = total % workers;
  return Array.from({ length: workers }, (_, idx) => base + (idx < remainder ? 1 : 0));
}

@Injectable()
export class LoadTestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: LoadTestsRepository,
    private readonly audit: AuditService,
    @Optional() @Inject(LOAD_TEST_EXECUTOR) private readonly executor?: LoadTestExecutorPort,
  ) {}

  private async reconcileIfRunning(row: LoadTestRun): Promise<LoadTestRun> {
    if (row.status !== 'RUNNING' || !this.executor?.isConfigured) {
      return row;
    }

    const found: LoadTestWorkerResult[] = [];
    for (let i = 0; i < row.worker_count; i++) {
      const key = `runs/${row.id}/workers/worker-${i}.json`;
      try {
        const res = await this.executor.readWorkerResult(key);
        if (res) found.push(res);
      } catch {
        // Transient S3 read issue; retry on next poll
        return row;
      }
    }

    const elapsedSec = (Date.now() - row.started_at.getTime()) / 1000;
    const deadlineSec = row.duration_seconds + row.ramp_up_seconds + 150;
    const timedOutWaiting = elapsedSec > deadlineSec;

    if (found.length < row.worker_count && !timedOutWaiting) {
      return row;
    }

    const now = new Date();
    const merged = mergeWorkerResults(found, row.worker_count, row.concurrency);
    const finalStatus =
      found.length === 0 && timedOutWaiting
        ? row.cancel_requested_at
          ? 'CANCELLED'
          : 'TIMED_OUT'
        : merged.status;
    const finalError =
      found.length === 0 && timedOutWaiting
        ? 'Timed out waiting for Lambda worker result artifacts in S3.'
        : merged.errorMessage;

    return this.prisma
      .$transaction((tx) =>
        this.repo.update(tx, row.id, {
          status: finalStatus,
          result_summary: merged.summary as unknown as Prisma.InputJsonValue,
          worker_results: found as unknown as Prisma.InputJsonValue,
          error_message: finalError,
          finished_at: now,
          updated_at: now,
        }),
      )
      .catch(throwDatabaseError);
  }

  async list(query: Record<string, unknown>): Promise<LoadTestRunListResponse> {
    for (const key of Object.keys(query)) {
      if (!ALLOWED_LIST_FILTERS.has(key)) throw new ApiError('invalid_request');
    }

    let limit = 50;
    if (query.limit !== undefined && query.limit !== '') {
      const parsed = Number(query.limit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
        throw new ApiError('invalid_request');
      }
      limit = parsed;
    }

    const where: Prisma.LoadTestRunWhereInput = {};
    if (typeof query.status === 'string' && query.status) {
      if (!(LOAD_TEST_STATUSES as readonly string[]).includes(query.status)) {
        throw new ApiError('invalid_request');
      }
      where.status = query.status;
    }
    if (typeof query.engine === 'string' && query.engine) {
      if (!(LOAD_TEST_ENGINES as readonly string[]).includes(query.engine)) {
        throw new ApiError('invalid_request');
      }
      where.engine = query.engine;
    }
    if (typeof query.server_id === 'string' && query.server_id.trim()) {
      const sv = query.server_id.trim();
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sv)) {
        where.target_server_id = sv;
      } else {
        where.target_server_name = sv.slice(0, 128);
      }
    }

    const rows = await this.prisma
      .$transaction((tx) => this.repo.list(tx, where, limit))
      .catch(throwDatabaseError);

    const reconciled = await Promise.all(rows.map((r) => this.reconcileIfRunning(r)));
    const items = reconciled.map(loadTestRunDto);
    return {
      items,
      executorConfigured: Boolean(this.executor?.isConfigured),
      summary: {
        total: items.length,
        running: items.filter((i) => i.status === 'RUNNING').length,
        completed: items.filter((i) => i.status === 'COMPLETED').length,
        failed: items.filter((i) => i.status === 'FAILED' || i.status === 'TIMED_OUT').length,
        cancelled: items.filter((i) => i.status === 'CANCELLED').length,
      },
    };
  }

  async get(id: string): Promise<LoadTestRunDto> {
    const runId = inventoryId(id);
    const row = await this.prisma
      .$transaction((tx) => this.repo.findById(tx, runId))
      .catch(throwDatabaseError);
    if (!row) throw new ApiError('not_found');
    const reconciled = await this.reconcileIfRunning(row);
    return loadTestRunDto(reconciled);
  }

  async createRun(
    input: CreateLoadTestRunDto,
    actor: UserPrincipal,
    requestId: string,
  ): Promise<LoadTestRunDto> {
    if (!this.executor?.isConfigured || !this.executor.bucket) {
      throw new ApiError('dependency_unavailable');
    }

    const targetUrl = validatePublicHttpUrl(input.targetUrl);
    const workerCount = Math.min(input.workerCount ?? 1, input.concurrency);
    const rampUpSeconds = input.rampUpSeconds ?? 5;
    const customScriptText = input.script?.trim() || '';
    const scriptText = customScriptText || defaultScriptForEngine(input.engine);
    const runId = randomUUID();
    const ext = input.engine === 'k6' ? 'js' : 'py';
    const scriptKey = `runs/${runId}/script.${ext}`;
    const cancelKey = `runs/${runId}/cancel`;
    const now = new Date();
    const createdBy = (actor.display || actor.subject || 'admin').slice(0, 128);

    let targetServerId: string | null = null;
    let targetServerName: string | null = null;
    if (input.targetServerId) {
      const sid = inventoryId(input.targetServerId);
      const server = await this.prisma
        .$transaction((tx) => tx.server.findUnique({ where: { id: sid }, select: { id: true, name: true } }))
        .catch(throwDatabaseError);
      if (!server) throw new ApiError('not_found');
      targetServerId = server.id;
      targetServerName = server.name;
    }

    // Upload test script to S3 first so all Lambda workers can read it immediately
    await this.executor.putScript(
      scriptKey,
      scriptText,
      input.engine === 'k6' ? 'application/javascript' : 'text/x-python',
    );

    const saved = await this.prisma
      .$transaction(async (tx) => {
        const row = await this.repo.create(tx, {
          id: runId,
          name: input.name.trim(),
          engine: input.engine,
          target_url: targetUrl,
          target_server_id: targetServerId,
          target_server_name: targetServerName,
          status: 'RUNNING',
          concurrency: input.concurrency,
          duration_seconds: input.durationSeconds,
          ramp_up_seconds: rampUpSeconds,
          worker_count: workerCount,
          script_s3_key: scriptKey,
          custom_script: Boolean(customScriptText),
          created_by: createdBy,
          started_at: now,
          created_at: now,
          updated_at: now,
        });
        await this.audit.append(tx, {
          actor,
          operation: 'create',
          target: { type: 'load_test_run', id: row.id },
          outcome: 'success',
          request_id: requestId,
          delta: {
            name: row.name,
            engine: row.engine,
            target_url: row.target_url,
            concurrency: row.concurrency,
            duration_seconds: row.duration_seconds,
            worker_count: row.worker_count,
          },
        });
        return row;
      })
      .catch(throwDatabaseError);

    // Fan out N parallel async Lambda Container invocations
    const slices = splitConcurrency(input.concurrency, workerCount);
    const bucket = this.executor.bucket;
    try {
      await Promise.all(
        slices.map((workerConcurrency, workerIndex) =>
          this.executor!.invokeWorker({
            runId,
            workerIndex,
            workerCount,
            engine: input.engine,
            targetUrl,
            concurrency: workerConcurrency,
            durationSeconds: input.durationSeconds,
            rampUpSeconds,
            bucket,
            scriptKey,
            resultKey: `runs/${runId}/workers/worker-${workerIndex}.json`,
            cancelKey,
          }),
        ),
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message.slice(0, 500) : 'Lambda invocation failed';
      const failed = await this.prisma
        .$transaction((tx) =>
          this.repo.update(tx, runId, {
            status: 'FAILED',
            error_message: `Failed to invoke load-tester Lambda: ${msg}`,
            finished_at: new Date(),
            updated_at: new Date(),
          }),
        )
        .catch(throwDatabaseError);
      return loadTestRunDto(failed);
    }

    return loadTestRunDto(saved);
  }

  async cancelRun(
    id: string,
    actor: UserPrincipal,
    requestId: string,
  ): Promise<LoadTestRunDto> {
    const runId = inventoryId(id);
    const existing = await this.prisma
      .$transaction((tx) => this.repo.findById(tx, runId))
      .catch(throwDatabaseError);
    if (!existing) throw new ApiError('not_found');
    if (existing.status !== 'RUNNING') throw new ApiError('conflict');

    if (this.executor?.isConfigured) {
      await this.executor.writeCancelMarker(`runs/${runId}/cancel`);
    }

    const now = new Date();
    const updated = await this.prisma
      .$transaction(async (tx) => {
        const row = await this.repo.update(tx, runId, {
          cancel_requested_at: now,
          updated_at: now,
        });
        await this.audit.append(tx, {
          actor,
          operation: 'update',
          target: { type: 'load_test_run', id: row.id },
          outcome: 'success',
          request_id: requestId,
          delta: { status: 'CANCEL_REQUESTED' },
        });
        return row;
      })
      .catch(throwDatabaseError);

    return loadTestRunDto(updated);
  }

  async deleteRun(
    id: string,
    actor: UserPrincipal,
    requestId: string,
  ): Promise<void> {
    const runId = inventoryId(id);
    await this.prisma
      .$transaction(async (tx) => {
        const existing = await this.repo.findById(tx, runId);
        if (!existing) throw new ApiError('not_found');
        if (existing.status === 'RUNNING') throw new ApiError('conflict');
        await this.repo.delete(tx, runId);
        await this.audit.append(tx, {
          actor,
          operation: 'delete',
          target: { type: 'load_test_run', id: runId },
          outcome: 'success',
          request_id: requestId,
          delta: { name: existing.name, engine: existing.engine },
        });
      })
      .catch(throwDatabaseError);
  }
}
