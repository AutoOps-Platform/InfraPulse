import { describe, expect, it } from 'vitest';
import { ApiError } from '../app/common/errors.js';
import { parseStrictJson, replaceControlChars } from '../app/common/pagination.js';
import { normalizeAiopsBaseUrl } from './aiops.config.js';
import { hasAwsEnv, validateAwsConfig } from './aws.config.js';

const VALID_AWS_ENV: NodeJS.ProcessEnv = {
  AWS_REGION: 'us-east-1',
  INFRAPULSE_AWS_ACCOUNT_ID: '123456789012',
  INFRAPULSE_DEPLOYMENT_ID: 'prod-202612',
  INFRAPULSE_OWNER: 'sre-team',
  INFRAPULSE_HYBRID_ROLE_NAME: 'InfraPulseHybridRole',
  INFRAPULSE_ELIGIBILITY_VALUE: 'eligible-v1',
  INFRAPULSE_METRIC_NAMESPACE: 'InfraPulse/Host',
  INFRAPULSE_AMP_ENDPOINT:
    'https://aps-workspaces.us-east-1.amazonaws.com/workspaces/ws-12345678-abcd/',
};

describe('Config & strict JSON validation', () => {
  it('validates dynamic AWS config without hardcoded account/region literals', () => {
    expect(hasAwsEnv(VALID_AWS_ENV)).toBe(true);
    const cfg = validateAwsConfig(VALID_AWS_ENV);
    expect(cfg.region).toBe('us-east-1');
    expect(cfg.accountId).toBe('123456789012');
    expect(cfg.deploymentId).toBe('prod-202612');
    expect(cfg.configDocument).toBe('InfraPulse-prod-202612-Configure');
    expect(cfg.cleanupDocument).toBe('InfraPulse-prod-202612-Decommission');
    expect(cfg.maxActiveNodes).toBe(5);
  });

  it('rejects static AWS credentials and custom endpoint overrides', () => {
    expect(() => validateAwsConfig({ ...VALID_AWS_ENV, AWS_ACCESS_KEY_ID: 'AKIA1234567890' })).toThrow(
      'Invalid AWS configuration.',
    );
    expect(() =>
      validateAwsConfig({ ...VALID_AWS_ENV, AWS_ENDPOINT_URL_SSM: 'http://127.0.0.1:4566' }),
    ).toThrow('Invalid AWS configuration.');
  });

  it('normalizes AIOps base URL and rejects unsafe protocols', () => {
    expect(normalizeAiopsBaseUrl('http://aiops-server:8000/')).toBe('http://aiops-server:8000');
    expect(normalizeAiopsBaseUrl(undefined)).toBe('');
    expect(() => normalizeAiopsBaseUrl('ftp://aiops-server:8000')).toThrow();
  });

  it('parses valid strict JSON and rejects duplicate or prototype-pollution keys', () => {
    expect(parseStrictJson(Buffer.from('{"a":1,"nested":{"b":"ok","arr":[1,2]}}'))).toEqual({
      a: 1,
      nested: { b: 'ok', arr: [1, 2] },
    });
    expect(() => parseStrictJson(Buffer.from('{"a":1,"a":2}'))).toThrow(ApiError);
    expect(() => parseStrictJson(Buffer.from('{"__proto__":{"polluted":true}}'))).toThrow(ApiError);
    expect(() => parseStrictJson(Buffer.from('{"\\u005f_proto__":{}}'))).toThrow(ApiError);
    expect(() => parseStrictJson(Buffer.from('{"constructor":1}'))).toThrow(ApiError);
    expect(() => parseStrictJson(Buffer.from('{"a":1,}'))).toThrow(ApiError);
  });

  it('replaces ASCII control characters without corrupting Unicode characters', () => {
    expect(replaceControlChars('Máy chủ\t01\n🚀')).toBe('Máy chủ 01 🚀');
  });
});
