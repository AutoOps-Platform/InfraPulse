import { Injectable } from '@nestjs/common';
import type { AiopsIncident } from '../../../../generated/prisma/client.js';
import {
  REMEDIATION_SSM_ACTIONS,
  type AwsPort,
  type RemediationSsmAction,
} from '../../../../integrations/aws/aws.port.js';
import { isUuid } from '../../../common/pagination.js';
import { PrismaService } from '../../../prisma/prisma.service.js';
import type { Platform } from '../../onboarding/dto/onboarding.dto.js';
import type { SslTargetsService } from '../../ssl-targets/services/ssl-targets.service.js';

export type RemediationStatus = 'succeeded' | 'failed' | 'dispatched' | 'skipped';

export interface RemediationExecution {
  status: RemediationStatus;
  commandId: string | null;
  output: string;
  executedAt: Date;
}

const TARGET_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ALLOWED_SERVICES = [
  'nginx',
  'apache2',
  'httpd',
  'docker',
  'containerd',
  'caddy',
  'redis-server',
  'redis',
  'infrapulse-alloy',
  'alloy',
  'node_exporter',
  'order-worker',
  'InfraPulseAlloy',
  'Alloy',
  'W3SVC',
] as const;

function isSsmAction(value: string): value is RemediationSsmAction {
  return (REMEDIATION_SSM_ACTIONS as readonly string[]).includes(value);
}

function extractContainerTarget(incident: AiopsIncident): string {
  const raw = incident.target_id.trim();
  if (!raw || raw === incident.server_id) return '';
  const tail = raw.includes('/')
    ? raw.slice(raw.lastIndexOf('/') + 1)
    : raw.includes(':')
      ? raw.slice(raw.lastIndexOf(':') + 1)
      : raw;
  const clean = tail.trim();
  return TARGET_NAME_RE.test(clean) ? clean : '';
}

function extractServiceTarget(incident: AiopsIncident): string {
  const raw = incident.target_id.trim();
  if (raw && raw !== incident.server_id) {
    const tail = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1).trim() : raw;
    if (
      ALLOWED_SERVICES.some((s) => s.toLowerCase() === tail.toLowerCase()) ||
      /^infrapulse-[a-z0-9._-]{1,48}$/i.test(tail)
    ) {
      return tail;
    }
  }
  const haystack = `${incident.alert_name} ${incident.summary} ${incident.proposed_resolution ?? ''}`.toLowerCase();
  for (const svc of ALLOWED_SERVICES) {
    if (new RegExp(`\\b${svc.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(haystack)) {
      return svc;
    }
  }
  return '';
}

@Injectable()
export class AiopsRemediationService {
  private aws?: AwsPort;
  private sslTargets?: SslTargetsService;

  constructor(private readonly prisma: PrismaService) {}

  setAwsPort(aws: AwsPort): void {
    this.aws = aws;
  }

  setSslTargets(sslTargets: SslTargetsService): void {
    this.sslTargets = sslTargets;
  }

  async executeForIncident(incident: AiopsIncident): Promise<RemediationExecution> {
    const executedAt = new Date();
    const action = (incident.recommended_action_id ?? '').trim();

    if (!action || action === 'manual-review') {
      return {
        status: 'skipped',
        commandId: null,
        output: 'Sự cố yêu cầu xử lý thủ công (manual-review); không thực thi lệnh tự động.',
        executedAt,
      };
    }

    try {
      if (action === 'reprobe-ssl-target') {
        return await this.executeSslReprobe(incident, executedAt);
      }
      if (isSsmAction(action)) {
        return await this.executeSsmAction(incident, action, executedAt);
      }
      return {
        status: 'skipped',
        commandId: null,
        output: `Hành động '${action}' không thuộc danh sách cho phép tự động thực thi (allowlist).`,
        executedAt,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'unexpected_error';
      return {
        status: 'failed',
        commandId: null,
        output: `Lỗi khi thực thi hành động '${action}': ${msg.slice(0, 400)}`,
        executedAt,
      };
    }
  }

  private async executeSslReprobe(
    incident: AiopsIncident,
    executedAt: Date,
  ): Promise<RemediationExecution> {
    if (!this.sslTargets) {
      return {
        status: 'failed',
        commandId: null,
        output: 'Dịch vụ kiểm tra SSL chưa sẵn sàng trên management-backend.',
        executedAt,
      };
    }
    const candidates = [incident.target_id, incident.server_id]
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const targets = await this.prisma.sslTarget.findMany({ where: { enabled: true } });
    const matched = targets.find((t) => {
      const hostPort = `${t.host}:${t.port}`.toLowerCase();
      return candidates.some(
        (c) =>
          c === t.id.toLowerCase() ||
          c === hostPort ||
          c === t.host.toLowerCase() ||
          c === t.name.toLowerCase(),
      );
    });
    if (!matched) {
      return {
        status: 'failed',
        commandId: null,
        output: `Không tìm thấy mục tiêu SSL khớp với '${incident.target_id}' để kiểm tra lại.`,
        executedAt,
      };
    }
    const probed = await this.sslTargets.probeOne(matched.id);
    if (probed.lastError) {
      return {
        status: 'failed',
        commandId: null,
        output: `Đã kiểm tra lại ${probed.host}:${probed.port} — lỗi: ${probed.lastError}`,
        executedAt,
      };
    }
    return {
      status: 'succeeded',
      commandId: null,
      output: `Đã kiểm tra lại ${probed.host}:${probed.port} — chứng chỉ hợp lệ (CN=${probed.subjectCn ?? 'n/a'}, hết hạn ${probed.notAfter ?? 'n/a'}).`,
      executedAt,
    };
  }

  private async executeSsmAction(
    incident: AiopsIncident,
    actionId: RemediationSsmAction,
    executedAt: Date,
  ): Promise<RemediationExecution> {
    if (!this.aws?.executeRemediation) {
      return {
        status: 'failed',
        commandId: null,
        output: 'AWS SSM runtime chưa được cấu hình để thực thi lệnh từ xa.',
        executedAt,
      };
    }

    const serverRef = incident.server_id.trim();
    const binding = await this.prisma.managedNodeBinding.findFirst({
      where: {
        state: 'Active',
        OR: [
          ...(isUuid(serverRef) ? [{ server_id: serverRef }] : []),
          { managed_node_id: serverRef },
          { server: { name: { equals: serverRef, mode: 'insensitive' } } },
        ],
      },
      orderBy: { generation: 'desc' },
    });

    if (!binding) {
      return {
        status: 'failed',
        commandId: null,
        output: `Không tìm thấy máy chủ đang hoạt động (Active SSM binding) cho '${serverRef}'.`,
        executedAt,
      };
    }

    let targetName = '';
    if (actionId === 'restart-approved-container') {
      targetName = extractContainerTarget(incident);
      if (!targetName) {
        return {
          status: 'failed',
          commandId: null,
          output: `Không xác định được tên container hợp lệ từ target '${incident.target_id}'.`,
          executedAt,
        };
      }
    } else if (actionId === 'collect-container-diagnostics') {
      targetName = extractContainerTarget(incident);
    } else if (actionId === 'restart-approved-service') {
      targetName = extractServiceTarget(incident);
      if (!targetName) {
        return {
          status: 'failed',
          commandId: null,
          output: `Không xác định được tên dịch vụ trong allowlist cho sự cố '${incident.alert_name}'.`,
          executedAt,
        };
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    try {
      const result = await this.aws.executeRemediation(
        {
          serverId: binding.server_id,
          enrollmentId: binding.enrollment_id,
          nodeId: binding.managed_node_id,
          platform: binding.platform as Platform,
          actionId,
          targetName,
          incidentId: incident.id,
        },
        controller.signal,
      );
      if (result.kind === 'Error') {
        return {
          status: 'failed',
          commandId: null,
          output: result.message,
          executedAt,
        };
      }
      return {
        status: result.status,
        commandId: result.commandId,
        output: result.output,
        executedAt,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
