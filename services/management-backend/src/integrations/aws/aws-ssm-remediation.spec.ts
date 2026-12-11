import {
  GetCommandInvocationCommand,
  ListCommandInvocationsCommand,
  ListTagsForResourceCommand,
  SendCommandCommand,
} from '@aws-sdk/client-ssm';
import { describe, expect, it, vi } from 'vitest';
import type { AwsConfig } from '../../config/app.config.js';
import { buildOwnedTags, type AwsClients } from './aws-client.factory.js';
import { AwsSsmRemediationAdapter } from './aws-ssm-remediation.adapter.js';

const SERVER_ID = '11111111-1111-4111-8111-111111111111';
const ENROLLMENT_ID = '22222222-2222-4222-8222-222222222222';
const INCIDENT_ID = '33333333-3333-4333-8333-333333333333';
const COMMAND_ID = '44444444-4444-4444-8444-444444444444';
const NODE_ID = 'mi-0123456789abcdef0';

const CONFIG: AwsConfig = {
  region: 'ap-southeast-1',
  accountId: '123456789012',
  deploymentId: 'lab-20261118',
  owner: 'sre',
  roleName: 'InfraPulseRole',
  eligibility: 'eligible',
  namespace: 'InfraPulse',
  ampEndpoint: null,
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

describe('AwsSsmRemediationAdapter', () => {
  it('polls ListCommandInvocations while InProgress and returns Success output cleanly', async () => {
      let pollCount = 0;
      const clients: AwsClients = {
        mutation: {
          send: vi.fn(async (cmd) => {
            if (cmd instanceof SendCommandCommand) {
              return { Command: { CommandId: COMMAND_ID } };
            }
            throw new Error('unexpected mutation');
          }),
        },
        read: {
          send: vi.fn(async (cmd) => {
            if (cmd instanceof ListTagsForResourceCommand) {
              return {
                TagList: buildOwnedTags(CONFIG, {
                  serverId: SERVER_ID,
                  enrollmentId: ENROLLMENT_ID,
                }),
              };
            }
            if (cmd instanceof ListCommandInvocationsCommand) {
              pollCount += 1;
              if (pollCount === 1) {
                return {
                  CommandInvocations: [
                    {
                      CommandId: COMMAND_ID,
                      InstanceId: NODE_ID,
                      Status: 'InProgress',
                      CommandPlugins: [],
                    },
                  ],
                };
              }
              return {
                CommandInvocations: [
                  {
                    CommandId: COMMAND_ID,
                    InstanceId: NODE_ID,
                    Status: 'Success',
                    CommandPlugins: [
                      {
                        Name: 'remediateLinux',
                        Status: 'Success',
                        Output: JSON.stringify({
                          ok: true,
                          detail: "Restarted container 'demo-web-2'; current state: running/starting.",
                        }),
                      },
                    ],
                  },
                ],
              };
            }
            if (cmd instanceof GetCommandInvocationCommand) {
              return {
                Status: 'Success',
                StandardOutputContent: JSON.stringify({
                  ok: true,
                  detail: "Restarted container 'demo-web-2'; current state: running/starting.",
                }),
                StandardErrorContent: '',
              };
            }
            throw new Error('unexpected read');
          }),
        },
      };

      const adapter = new AwsSsmRemediationAdapter(CONFIG, clients, 10);
      const result = await adapter.executeRemediation(
        {
          serverId: SERVER_ID,
          enrollmentId: ENROLLMENT_ID,
          nodeId: NODE_ID,
          platform: 'linux',
          actionId: 'restart-approved-container',
          targetName: 'demo-web-2',
          incidentId: INCIDENT_ID,
        },
        new AbortController().signal,
      );

      expect(pollCount).toBe(2);
      expect(result).toEqual({
        kind: 'Executed',
        status: 'succeeded',
        commandId: COMMAND_ID,
        output: "Restarted container 'demo-web-2'; current state: running/starting.",
      });
  });
});
