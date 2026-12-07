import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { AwsConfig } from '../../config/app.config.js';

type ContainerCredentials = ReturnType<
  typeof import('@aws-sdk/credential-provider-http').fromHttp
>;

export interface LoadTestWorkerPayload {
  readonly runId: string;
  readonly workerIndex: number;
  readonly workerCount: number;
  readonly engine: 'k6' | 'locust';
  readonly targetUrl: string;
  readonly concurrency: number;
  readonly durationSeconds: number;
  readonly rampUpSeconds: number;
  readonly bucket: string;
  readonly scriptKey: string;
  readonly resultKey: string;
  readonly cancelKey: string;
}

export interface LoadTestWorkerResult {
  readonly runId: string;
  readonly workerIndex: number;
  readonly engine: 'k6' | 'locust';
  readonly status: 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'TIMED_OUT';
  readonly completeness: 'complete' | 'partial';
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly durationMs: number | null;
  readonly errorMessage: string | null;
  readonly load: {
    readonly requestedConcurrency: number;
    readonly achievedConcurrency: number | null;
    readonly iterations: number | null;
  };
  readonly traffic: {
    readonly requestCount: number | null;
    readonly throughputRps: number | null;
  };
  readonly successFailure: {
    readonly successfulRequests: number | null;
    readonly failedRequests: number | null;
    readonly successRate: number | null;
    readonly errorRate: number | null;
  };
  readonly latency: {
    readonly averageMs: number | null;
    readonly p50Ms: number | null;
    readonly p90Ms: number | null;
    readonly p95Ms: number | null;
    readonly p99Ms: number | null;
    readonly maxMs: number | null;
  };
  readonly http: {
    readonly statusDistribution: Record<string, number> | null;
    readonly http2xx: number | null;
    readonly http3xx: number | null;
    readonly http4xx: number | null;
    readonly http5xx: number | null;
  };
  readonly checks: {
    readonly passed: number | null;
    readonly failed: number | null;
    readonly passRate: number | null;
  };
}

export interface LoadTestExecutorPort {
  readonly isConfigured: boolean;
  readonly bucket: string | null;
  readonly functionName: string | null;
  putScript(key: string, scriptText: string, contentType: string): Promise<void>;
  invokeWorker(payload: LoadTestWorkerPayload): Promise<void>;
  readWorkerResult(key: string): Promise<LoadTestWorkerResult | null>;
  writeCancelMarker(key: string): Promise<void>;
}

export const LOAD_TEST_EXECUTOR = Symbol('LOAD_TEST_EXECUTOR');

export class AwsLoadTestLambdaExecutor implements LoadTestExecutorPort {
  readonly isConfigured: boolean;
  readonly bucket: string | null;
  readonly functionName: string | null;
  private readonly s3?: S3Client;
  private readonly lambda?: LambdaClient;

  constructor(config: AwsConfig, credentials?: ContainerCredentials) {
    this.bucket = config.loadTesterBucket;
    this.functionName = config.loadTesterFunctionName;
    this.isConfigured = Boolean(this.bucket && this.functionName);
    if (this.isConfigured) {
      const baseOpts = {
        region: config.region,
        ignoreConfiguredEndpointUrls: true,
        useFipsEndpoint: false,
        useDualstackEndpoint: false,
        ...(credentials === undefined ? {} : { credentials }),
      };
      this.s3 = new S3Client(baseOpts);
      this.lambda = new LambdaClient(baseOpts);
    }
  }

  async putScript(key: string, scriptText: string, contentType: string): Promise<void> {
    if (!this.s3 || !this.bucket) {
      throw new Error('Load tester S3 bucket is not configured.');
    }
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: Buffer.from(scriptText, 'utf-8'),
        ContentType: contentType,
      }),
    );
  }

  async invokeWorker(payload: LoadTestWorkerPayload): Promise<void> {
    if (!this.lambda || !this.functionName) {
      throw new Error('Load tester Lambda function is not configured.');
    }
    await this.lambda.send(
      new InvokeCommand({
        FunctionName: this.functionName,
        InvocationType: 'Event',
        Payload: Buffer.from(JSON.stringify(payload), 'utf-8'),
      }),
    );
  }

  async readWorkerResult(key: string): Promise<LoadTestWorkerResult | null> {
    if (!this.s3 || !this.bucket) return null;
    try {
      const resp = await this.s3.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      );
      const raw = await resp.Body?.transformToString('utf-8');
      if (!raw) return null;
      return JSON.parse(raw) as LoadTestWorkerResult;
    } catch (error: unknown) {
      const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) {
        return null;
      }
      throw error;
    }
  }

  async writeCancelMarker(key: string): Promise<void> {
    if (!this.s3 || !this.bucket) {
      throw new Error('Load tester S3 bucket is not configured.');
    }
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: Buffer.from('cancelled\n', 'utf-8'),
        ContentType: 'text/plain',
      }),
    );
  }
}

export function createLoadTestExecutor(
  config: AwsConfig,
  credentials?: ContainerCredentials,
): LoadTestExecutorPort | undefined {
  if (!config.loadTesterBucket || !config.loadTesterFunctionName) return undefined;
  return new AwsLoadTestLambdaExecutor(config, credentials);
}
