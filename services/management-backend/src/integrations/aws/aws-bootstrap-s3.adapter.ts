import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import type { AwsConfig } from '../../config/app.config.js';
import { fail, sendAws, toErrorCode, withScope, type AwsClients } from './aws-client.factory.js';
import type {
  BootstrapArtifactInput,
  MutationResult,
  PublishBootstrapArtifactResult,
} from './aws.port.js';

const BOOTSTRAP_KEY_RE =
  /^bootstrap\/[a-f0-9-]{36}\/[a-f0-9-]{36}\/[a-f0-9-]{36}\.(?:sh|ps1)$/;

export class AwsBootstrapS3Adapter {
  constructor(
    private readonly config: AwsConfig,
    private readonly clients: AwsClients,
    private readonly now: () => Date,
  ) {}

  readonly publishBootstrapArtifact = async (
    input: BootstrapArtifactInput,
    signal: AbortSignal,
  ): Promise<PublishBootstrapArtifactResult> => {
    try {
      const bucket = this.config.bootstrapBucket;
      if (
        !bucket ||
        !this.clients.s3 ||
        !this.clients.presignGet ||
        !BOOTSTRAP_KEY_RE.test(input.key) ||
        !Buffer.isBuffer(input.body) ||
        input.body.length === 0 ||
        input.body.length > 262_144 ||
        !['text/x-shellscript', 'text/plain'].includes(input.contentType) ||
        !Number.isInteger(input.expiresInSeconds) ||
        input.expiresInSeconds < 60 ||
        input.expiresInSeconds > 1800
      ) {
        fail('invalid_input');
      }

      return await withScope(signal, 8000, async (s) => {
        await sendAws(
          this.clients.s3!,
          new PutObjectCommand({
            Bucket: bucket,
            Key: input.key,
            Body: input.body,
            ContentType: input.contentType,
            CacheControl: 'no-store',
            ServerSideEncryption: 'AES256',
          }),
          s,
        );
        const signedAt = this.now();
        const url = await this.clients.presignGet!(
          new GetObjectCommand({
            Bucket: bucket,
            Key: input.key,
            ResponseCacheControl: 'no-store',
          }),
          input.expiresInSeconds,
        );
        if (
          s.aborted ||
          typeof url !== 'string' ||
          url.length > 4096 ||
          /[\s'"]/.test(url) ||
          !url.startsWith(`https://${bucket}.s3.${this.config.region}.amazonaws.com/${input.key}?`)
        ) {
          fail('invalid_response');
        }
        return {
          kind: 'Known',
          url,
          expiresAt: new Date(+signedAt + input.expiresInSeconds * 1000),
        };
      });
    } catch (e) {
      const code = toErrorCode(e);
      return { kind: code === 'permission_denied' ? 'Denied' : 'Error', code };
    }
  };

  readonly deleteBootstrapArtifact = async (
    key: string,
    signal: AbortSignal,
  ): Promise<MutationResult> => {
    try {
      const bucket = this.config.bootstrapBucket;
      if (!bucket || !this.clients.s3 || !BOOTSTRAP_KEY_RE.test(key)) {
        fail('invalid_input');
      }
      return await withScope(signal, 5000, async (s) => {
        await sendAws(this.clients.s3!, new DeleteObjectCommand({ Bucket: bucket, Key: key }), s);
        return { kind: 'Known' };
      });
    } catch (e) {
      return { kind: 'Error', code: toErrorCode(e) };
    }
  };
}
