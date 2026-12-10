import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  CreateActivationCommand,
  DeleteActivationCommand,
  DeregisterManagedInstanceCommand,
  DescribeActivationsCommand,
  DescribeInstanceInformationCommand,
  GetCommandInvocationCommand,
  ListCommandInvocationsCommand,
  ListCommandsCommand,
  ListTagsForResourceCommand,
  SSMClient,
  SendCommandCommand,
} from '@aws-sdk/client-ssm';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { AwsConfig } from '../../config/app.config.js';
import { queryAmpRange, type AmpRangePoint } from './amp-query.js';
import { remoteWriteToAmp, type AmpRemoteWriteFn } from './amp-remote-write.js';
import type { ActivationIntent, AwsErrorCode } from './aws.port.js';

export interface AwsCommand {
  readonly input: object;
  readonly constructor: { readonly name: string };
}

export interface AwsSender {
  readonly send: (command: AwsCommand, options: { abortSignal: AbortSignal }) => Promise<unknown>;
}

export interface AwsClients {
  mutation: AwsSender;
  read: AwsSender;
  s3?: AwsSender;
  presignGet?: (command: GetObjectCommand, expiresIn: number) => Promise<string>;
  ampQueryRange?: (
    promql: string,
    startSec: number,
    endSec: number,
    stepSec: number,
    signal: AbortSignal,
  ) => Promise<AmpRangePoint[]>;
}

export type ContainerCredentials = ReturnType<
  typeof import('@aws-sdk/credential-provider-http').fromHttp
>;

function baseClientOptions(config: AwsConfig, credentials?: ContainerCredentials) {
  return {
    region: config.region,
    ignoreConfiguredEndpointUrls: true,
    useFipsEndpoint: false,
    useDualstackEndpoint: false,
    ...(credentials === undefined ? {} : { credentials }),
  };
}

export function createAmpRemoteWriter(
  config: AwsConfig,
  credentials?: ContainerCredentials,
): AmpRemoteWriteFn | undefined {
  if (!config.ampEndpoint) return undefined;
  const endpoint = config.ampEndpoint;
  const s3 = new S3Client(baseClientOptions(config, credentials));
  return (samples, signal) =>
    remoteWriteToAmp({
      endpoint,
      region: config.region,
      credentials: () => s3.config.credentials(),
      samples,
      signal,
    });
}

export function createAwsClients(
  config: AwsConfig,
  credentials?: ContainerCredentials,
): AwsClients {
  const options = baseClientOptions(config, credentials);
  const mutation = new SSMClient({ ...options, maxAttempts: 1 });
  const read = new SSMClient({ ...options, maxAttempts: 2 });
  const s3 = new S3Client({ ...options, maxAttempts: 2 });

  return {
    mutation: {
      async send(c, o) {
        if (c instanceof CreateActivationCommand) return mutation.send(c, o);
        if (c instanceof SendCommandCommand) return mutation.send(c, o);
        if (c instanceof DeleteActivationCommand) return mutation.send(c, o);
        if (c instanceof DeregisterManagedInstanceCommand) return mutation.send(c, o);
        throw new Error('invalid_input');
      },
    },
    read: {
      async send(c, o) {
        if (c instanceof DescribeActivationsCommand) return read.send(c, o);
        if (c instanceof DescribeInstanceInformationCommand) return read.send(c, o);
        if (c instanceof ListTagsForResourceCommand) return read.send(c, o);
        if (c instanceof ListCommandsCommand) return read.send(c, o);
        if (c instanceof ListCommandInvocationsCommand) return read.send(c, o);
        if (c instanceof GetCommandInvocationCommand) return read.send(c, o);
        throw new Error('invalid_input');
      },
    },
    s3: {
      async send(c, o) {
        if (c instanceof PutObjectCommand) return s3.send(c, o);
        if (c instanceof DeleteObjectCommand) return s3.send(c, o);
        throw new Error('invalid_input');
      },
    },
    presignGet: (command, expiresIn) => getSignedUrl(s3, command, { expiresIn }),
    ...(config.ampEndpoint
      ? {
          ampQueryRange: (promql, startSec, endSec, stepSec, signal) =>
            queryAmpRange({
              endpoint: config.ampEndpoint!,
              region: config.region,
              credentials: () => s3.config.credentials(),
              promql,
              startSec,
              endSec,
              stepSec,
              signal,
            }),
        }
      : {}),
  };
}

export class SafeFailure extends Error {
  constructor(readonly code: AwsErrorCode) {
    super(code);
  }
}

export function fail(code: AwsErrorCode): never {
  throw new SafeFailure(code);
}

export const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);

export const isNodeId = (v: unknown): v is string =>
  typeof v === 'string' && /^mi-[a-f0-9]{17}$/.test(v);

export const isSha256 = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

export const isValidDate = (v: unknown): v is Date => v instanceof Date && Number.isFinite(+v);

export const isAsciiText = (v: unknown, max = 128): v is string =>
  typeof v === 'string' && /^[\x20-\x7e]+$/.test(v) && v.length <= max;

export const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : fail('invalid_response');

export const asArray = (v: unknown, max: number): unknown[] =>
  Array.isArray(v) && v.length <= max ? v : fail('invalid_response');

export const deepEqual = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

export function exactKeys(v: unknown, keys: readonly string[]): Record<string, unknown> {
  const r = asRecord(v);
  if (Object.keys(r).length !== keys.length || keys.some((k) => !Object.hasOwn(r, k))) {
    fail('invalid_response');
  }
  return r;
}

export function toErrorCode(e: unknown): AwsErrorCode {
  if (e instanceof SafeFailure) return e.code;
  const rawName = e && typeof e === 'object' ? (e as { name?: unknown }).name : null;
  const name = typeof rawName === 'string' ? rawName : '';
  if (['AccessDeniedException', 'AccessDenied', 'UnauthorizedOperation'].includes(name)) {
    return 'permission_denied';
  }
  if (name === 'AbortError') return 'aborted';
  if (['TimeoutError', 'RequestTimeout'].includes(name)) return 'timeout';
  return 'dependency_unavailable';
}

export function toIsoStamp(v: unknown): string | null {
  if (isValidDate(v)) return v.toISOString();
  if (
    typeof v === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(v) &&
    Number.isFinite(Date.parse(v))
  ) {
    return new Date(v).toISOString();
  }
  return null;
}

export async function withScope<T>(
  signal: AbortSignal,
  ms: number,
  work: (scopedSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!signal || signal.aborted) fail('aborted');
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, ms);
  try {
    return await work(controller.signal);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

export async function sendAws(
  client: AwsSender,
  command: AwsCommand,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  if (signal.aborted) fail('aborted');
  const result = asRecord(await client.send(command, { abortSignal: signal }));
  if (signal.aborted) fail('aborted');
  return result;
}

export async function paginateAws(
  readClient: AwsSender,
  signal: AbortSignal,
  buildCommand: (token?: string) => AwsCommand,
  field: string,
): Promise<unknown[]> {
  let token: string | undefined;
  const seen = new Set<string>();
  const values: unknown[] = [];
  for (let page = 0; page < 10; page++) {
    const r = await sendAws(readClient, buildCommand(token), signal);
    values.push(...asArray(r[field] ?? [], 100));
    if (values.length > 1000) fail('invalid_response');
    if (r.NextToken === undefined || r.NextToken === '') return values;
    if (typeof r.NextToken !== 'string' || r.NextToken.length > 2048 || seen.has(r.NextToken)) {
      fail('invalid_response');
    }
    token = r.NextToken;
    seen.add(token);
  }
  return fail('invalid_response');
}

export function buildOwnedTags(
  config: AwsConfig,
  identity: Pick<ActivationIntent, 'serverId' | 'enrollmentId'>,
) {
  return [
    { Key: 'Project', Value: 'InfraPulse' },
    { Key: 'Environment', Value: config.deploymentId },
    { Key: 'InfraPulseDeployment', Value: config.deploymentId },
    { Key: 'Owner', Value: config.owner },
    { Key: 'ServerId', Value: identity.serverId },
    { Key: 'EnrollmentId', Value: identity.enrollmentId },
  ];
}

export function matchOwnedTags(
  config: AwsConfig,
  raw: unknown,
  identity?: Pick<ActivationIntent, 'serverId' | 'enrollmentId'>,
): { serverId: string; enrollmentId: string } | null {
  const tags = asArray(raw, 50).map(asRecord);
  if (new Set(tags.map((t) => t.Key)).size !== tags.length) fail('invalid_response');
  const get = (key: string) => tags.find((t) => t.Key === key)?.Value;
  const serverId = get('ServerId');
  const enrollmentId = get('EnrollmentId');
  if (!isUuid(serverId) || !isUuid(enrollmentId)) return null;
  const expected = buildOwnedTags(config, identity ?? { serverId, enrollmentId });
  return expected.every((t) => get(t.Key) === t.Value) ? { serverId, enrollmentId } : null;
}
