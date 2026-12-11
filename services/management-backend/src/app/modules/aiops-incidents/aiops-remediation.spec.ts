import {
  GetCommandInvocationCommand,
  ListCommandInvocationsCommand,
  ListTagsForResourceCommand,
  SendCommandCommand,
} from '@aws-sdk/client-ssm';
import { describe, expect, it, vi } from 'vitest';
import type { AiopsIncident } from '../../../generated/prisma/client.js';
import type { AwsConfig } from '../../../config/app.config.js';
import type { AwsClients } from '../../../integrations/aws/aws-client.factory.js';
import { AwsSsmRemediationAdapter } from '../../../integrations/aws/aws-ssm-remediation.adapter.js';
import { AiopsIncidentsService } from './services/aiops-incidents.service.js';
import { AiopsRemediationService } from './services/aiops-remediation.service.js';

const SERVER_ID = '11111111-1111-4111-8111-111111111111';
const ENROLLMENT_ID = '22222222-2222-4222-8222-222222222222';
const INCIDENT_ID = '33333333-3333-4333-8333-333333333333';
const COMMAND_ID = '44444444-4444-4444-8444-444444444444';
const NODE_ID = 'mi-0123456789abcdef0';

const AWS_CONFIG: AwsConfig = {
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

function makeIncident(overrides: Partial<AiopsIncident> = {}): AiopsIncident {
  const now = new Date('2026-12-11T07:00:00.000Z');
  return {
    id: INCIDENT_ID,
    fingerprint: 'fp-ctr-1',
    correlation_id: null,
    alert_name: 'ContainerUnhealthy',
    domain: 'container',
    target_id: 'vm-linux-01/nginx-demo',
    server_id: SERVER_ID,
    severity: 'medium',
    alert_status: 'firing',
    strategy: 'request_hitl_approval',
    summary: 'Container nginx-demo unhealthy',
    understanding: null,
    proposed_resolution: null,
    expected_impact: null,
    recommended_action_id: 'restart-approved-container',
    evidence: [],
    possible_causes: [],
    mcp_tools: [],
    llm_provider: 'deepseek',
    llm_model: 'deepseek-chat',
    confidence: 0.9,
    approval_id: 'apr-remed001',
    approval_status: 'pending',
    decided_by: null,
    decided_at: null,
    remediation_status: null,
    remediation_command_id: null,
    remediation_output: null,
    remediation_at: null,
    telegram_message_id: 101,
    resolved_at: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

describe('AwsSsmRemediationAdapter & AiopsRemediationService', () => {
  it('verifies ownership tags, sends allowlisted SSM remediate command, and parses JSON output', async () => {
    const mutationSend = vi.fn(async (cmd) => {
      expect(cmd).toBeInstanceOf(SendCommandCommand);
      const input = (cmd as SendCommandCommand).input;
      expect(input.DocumentName).toBe('InfraPulse-lab-20261118-Remediate');
      expect(input.InstanceIds).toEqual([NODE_ID]);
      expect(input.Parameters).toEqual({
        ActionId: ['restart-approved-container'],
        TargetName: ['nginx-demo'],
        IncidentId: [INCIDENT_ID],
      });
      return { Command: { CommandId: COMMAND_ID } };
    });

    const readSend = vi.fn(async (cmd) => {
      if (cmd instanceof ListTagsForResourceCommand) {
        return {
          TagList: [
            { Key: 'Project', Value: 'InfraPulse' },
            { Key: 'Environment', Value: 'lab-20261118' },
            { Key: 'InfraPulseDeployment', Value: 'lab-20261118' },
            { Key: 'Owner', Value: 'sre' },
            { Key: 'ServerId', Value: SERVER_ID },
            { Key: 'EnrollmentId', Value: ENROLLMENT_ID },
          ],
        };
      }
      if (cmd instanceof ListCommandInvocationsCommand) {
        return {
          CommandInvocations: [
            {
              CommandId: COMMAND_ID,
              InstanceId: NODE_ID,
              Status: 'Success',
              CommandPlugins: [{ Name: 'remediateLinux', Status: 'Success' }],
            },
          ],
        };
      }
      if (cmd instanceof GetCommandInvocationCommand) {
        return {
          Status: 'Success',
          StandardOutputContent: JSON.stringify({
            ok: true,
            action: 'restart-approved-container',
            target: 'nginx-demo',
            detail: "Restarted container 'nginx-demo'; current state: running/healthy.",
          }),
          StandardErrorContent: '',
        };
      }
      throw new Error('Unexpected read command');
    });

    const clients: AwsClients = {
      mutation: { send: mutationSend },
      read: { send: readSend },
    };
    const adapter = new AwsSsmRemediationAdapter(AWS_CONFIG, clients, 10);
    const prisma = {
      managedNodeBinding: {
        findFirst: vi.fn(async () => ({
          server_id: SERVER_ID,
          enrollment_id: ENROLLMENT_ID,
          managed_node_id: NODE_ID,
          platform: 'linux',
        })),
      },
    };

    const remediation = new AiopsRemediationService(prisma as never);
    remediation.setAwsPort({ executeRemediation: adapter.executeRemediation } as never);

    const result = await remediation.executeForIncident(makeIncident());
    expect(result.status).toBe('succeeded');
    expect(result.commandId).toBe(COMMAND_ID);
    expect(result.output).toContain("Restarted container 'nginx-demo'");
  });

  it('executes SSL reprobe directly via SslTargetsService and skips manual-review', async () => {
    const prisma = {
      sslTarget: {
        findMany: vi.fn(async () => [
          { id: '55555555-5555-4555-8555-555555555555', name: 'InfraPulse', host: 'infrapulse.hacmieu.com', port: 443 },
        ]),
      },
    };
    const sslTargets = {
      probeOne: vi.fn(async () => ({
        host: 'infrapulse.hacmieu.com',
        port: 443,
        subjectCn: '*.hacmieu.com',
        notAfter: '2027-01-01T00:00:00.000Z',
        lastError: null,
      })),
    };
    const remediation = new AiopsRemediationService(prisma as never);
    remediation.setSslTargets(sslTargets as never);

    const sslRes = await remediation.executeForIncident(
      makeIncident({
        domain: 'ssl',
        target_id: 'infrapulse.hacmieu.com:443',
        recommended_action_id: 'reprobe-ssl-target',
      }),
    );
    expect(sslRes.status).toBe('succeeded');
    expect(sslTargets.probeOne).toHaveBeenCalledWith('55555555-5555-4555-8555-555555555555');

    const skipRes = await remediation.executeForIncident(
      makeIncident({ recommended_action_id: 'manual-review' }),
    );
    expect(skipRes.status).toBe('skipped');
  });

  it('triggers remediation automatically on Telegram approval and persists execution result', async () => {
    const row = makeIncident();
    const store = new Map<string, AiopsIncident>([[row.id, row]]);
    const repo = {
      findByApprovalId: vi.fn(async () => store.get(row.id) ?? null),
      update: vi.fn(async (_tx, id: string, data: Partial<AiopsIncident>) => {
        const next = { ...store.get(id)!, ...data };
        store.set(id, next);
        return next;
      }),
    };
    const prisma = { $transaction: vi.fn((fn: (tx: unknown) => unknown) => fn({})) };
    const audit = { append: vi.fn(async () => undefined) };
    const remediation = {
      executeForIncident: vi.fn(async () => ({
        status: 'succeeded' as const,
        commandId: COMMAND_ID,
        output: 'Removed 4 temp file(s) in /tmp; freed 512 MB.',
        executedAt: new Date('2026-12-11T07:01:00.000Z'),
      })),
    };

    const service = new AiopsIncidentsService(
      prisma as never,
      repo as never,
      audit as never,
      remediation as never,
    );
    const updated = await service.decideByApprovalId('apr-remed001', {
      decision: 'approved',
      decidedBy: 'telegram:6401531618',
    });

    expect(remediation.executeForIncident).toHaveBeenCalledTimes(1);
    expect(updated.approvalStatus).toBe('approved');
    expect(updated.remediationStatus).toBe('succeeded');
    expect(updated.remediationCommandId).toBe(COMMAND_ID);
    expect(updated.remediationOutput).toContain('freed 512 MB');
  });
});
