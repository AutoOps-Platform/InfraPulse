import {
  GetCommandInvocationCommand,
  ListCommandInvocationsCommand,
  ListTagsForResourceCommand,
  SendCommandCommand,
} from '@aws-sdk/client-ssm';
import type { AwsConfig } from '../../config/app.config.js';
import {
  asArray,
  asRecord,
  fail,
  isNodeId,
  isUuid,
  matchOwnedTags,
  sendAws,
  toErrorCode,
  withScope,
  type AwsClients,
} from './aws-client.factory.js';
import {
  REMEDIATION_SSM_ACTIONS,
  type RemediationCommandInput,
  type RemediationCommandResult,
} from './aws.port.js';

const TARGET_NAME_RE = /^[A-Za-z0-9._-]{0,64}$/;
const POLL_INTERVAL_MS = 1500;
const MAX_POLL_MS = 18_000;
const TRANSIENT_POLL_ERRORS = new Set(['InvocationDoesNotExist', 'InvalidPluginName']);
const TERMINAL_FAILED = new Set(['Failed', 'Cancelled', 'TimedOut', 'Cancelling']);

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function formatInvocationOutput(stdoutRaw: unknown, stderrRaw: unknown, status: string): string {
  const stdout = typeof stdoutRaw === 'string' ? stdoutRaw.trim() : '';
  const stderr = typeof stderrRaw === 'string' ? stderrRaw.trim() : '';
  if (stdout) {
    const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(lines[i]) as { detail?: unknown; ok?: unknown };
        if (parsed && typeof parsed === 'object' && typeof parsed.detail === 'string' && parsed.detail.trim()) {
          return parsed.detail.trim().slice(0, 1200);
        }
      } catch {
        /* fallback to raw stdout */
      }
    }
    return stdout.slice(0, 1200);
  }
  if (stderr) return stderr.slice(0, 1200);
  return `SSM command finished with status ${status}.`;
}

export class AwsSsmRemediationAdapter {
  constructor(
    private readonly config: AwsConfig,
    private readonly clients: AwsClients,
    private readonly pollIntervalMs = POLL_INTERVAL_MS,
  ) {}

  private async readPluginOutput(
    commandId: string,
    nodeId: string,
    pluginName: string,
    fallbackOutput: unknown,
    status: string,
    signal: AbortSignal,
  ): Promise<string> {
    try {
      const inv = await sendAws(
        this.clients.read,
        new GetCommandInvocationCommand({
          CommandId: commandId,
          InstanceId: nodeId,
          PluginName: pluginName,
        }),
        signal,
      );
      return formatInvocationOutput(inv.StandardOutputContent, inv.StandardErrorContent, status);
    } catch {
      return formatInvocationOutput(fallbackOutput, '', status);
    }
  }

  readonly executeRemediation = async (
    input: RemediationCommandInput,
    signal: AbortSignal,
  ): Promise<RemediationCommandResult> => {
    try {
      if (
        !isUuid(input.serverId) ||
        !isUuid(input.enrollmentId) ||
        !isUuid(input.incidentId) ||
        !isNodeId(input.nodeId) ||
        !['linux', 'windows'].includes(input.platform) ||
        !REMEDIATION_SSM_ACTIONS.includes(input.actionId) ||
        !TARGET_NAME_RE.test(input.targetName)
      ) {
        fail('invalid_input');
      }

      return await withScope(signal, 25_000, async (s) => {
        const tags = await sendAws(
          this.clients.read,
          new ListTagsForResourceCommand({
            ResourceType: 'ManagedInstance',
            ResourceId: input.nodeId,
          }),
          s,
        );
        if (
          !matchOwnedTags(this.config, tags.TagList, {
            serverId: input.serverId,
            enrollmentId: input.enrollmentId,
          })
        ) {
          fail('conflict');
        }

        const sent = await sendAws(
          this.clients.mutation,
          new SendCommandCommand({
            DocumentName: this.config.remediateDocument,
            InstanceIds: [input.nodeId],
            Parameters: {
              ActionId: [input.actionId],
              TargetName: [input.targetName],
              IncidentId: [input.incidentId],
            },
            Comment: `InfraPulse:Remediate:${input.incidentId}`,
            TimeoutSeconds: 120,
            MaxConcurrency: '1',
            MaxErrors: '0',
          }),
          s,
        );
        const cmd = asRecord(sent.Command);
        if (!isUuid(cmd.CommandId)) fail('invalid_response');
        const commandId = cmd.CommandId;

        const pluginName = input.platform === 'linux' ? 'remediateLinux' : 'remediateWindows';
        const deadline = Date.now() + MAX_POLL_MS;
        while (!s.aborted && Date.now() < deadline) {
          await sleep(this.pollIntervalMs, s);
          if (s.aborted) break;
          try {
            const listed = await sendAws(
              this.clients.read,
              new ListCommandInvocationsCommand({
                CommandId: commandId,
                InstanceId: input.nodeId,
                Details: true,
              }),
              s,
            );
            const invocations = asArray(listed.CommandInvocations ?? [], 5).map(asRecord);
            if (invocations.length === 0) continue;

            const inv = invocations[0];
            const invStatus = typeof inv.Status === 'string' ? inv.Status : 'Unknown';
            const plugins = Array.isArray(inv.CommandPlugins)
              ? inv.CommandPlugins.map(asRecord)
              : [];
            const targetPlugin = plugins.find((p) => p.Name === pluginName);
            const pluginStatus =
              typeof targetPlugin?.Status === 'string' ? targetPlugin.Status : '';

            if (pluginStatus === 'Success' || invStatus === 'Success') {
              const output = await this.readPluginOutput(
                commandId,
                input.nodeId,
                pluginName,
                targetPlugin?.Output,
                'Success',
                s,
              );
              return { kind: 'Executed', status: 'succeeded', commandId, output };
            }
            if (TERMINAL_FAILED.has(pluginStatus) || TERMINAL_FAILED.has(invStatus)) {
              const finalStatus = TERMINAL_FAILED.has(pluginStatus) ? pluginStatus : invStatus;
              const output = await this.readPluginOutput(
                commandId,
                input.nodeId,
                pluginName,
                targetPlugin?.Output,
                finalStatus,
                s,
              );
              return { kind: 'Executed', status: 'failed', commandId, output };
            }
          } catch (err) {
            const name = err && typeof err === 'object' ? (err as { name?: unknown }).name : '';
            if (typeof name === 'string' && TRANSIENT_POLL_ERRORS.has(name)) continue;
            // Command was already sent; keep polling until deadline rather than misreporting send failure.
          }
        }

        return {
          kind: 'Executed',
          status: 'dispatched',
          commandId,
          output: `Đã gửi lệnh AWS SSM (${input.actionId}) xuống ${input.nodeId}; đang tiếp tục thực thi.`,
        };
      });
    } catch (e) {
      const code = toErrorCode(e);
      return {
        kind: 'Error',
        code,
        message: `Không thể gửi lệnh AWS SSM (${code}).`,
      };
    }
  };
}
