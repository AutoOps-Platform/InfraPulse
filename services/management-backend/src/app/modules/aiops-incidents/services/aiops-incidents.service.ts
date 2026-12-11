import { randomUUID } from 'node:crypto';
import { Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import type { AiopsIncident, Prisma } from '../../../../generated/prisma/client.js';
import { ApiError } from '../../../common/errors.js';
import { inventoryId } from '../../../common/pagination.js';
import { PrismaService, throwDatabaseError } from '../../../prisma/prisma.service.js';
import { AuditService } from '../../audit/services/audit.service.js';
import type { UserPrincipal } from '../../auth/guards/auth.guard.js';
import {
  AIOPS_ALERT_STATUSES,
  AIOPS_APPROVAL_STATUSES,
  AIOPS_DOMAINS,
  AIOPS_SEVERITIES,
  aiopsIncidentDto,
  type AiopsIncidentDto,
  type RecordAiopsIncidentDto,
  type RecordApprovalDecisionDto,
  type ResolveAiopsIncidentDto,
} from '../dto/aiops-incidents.dto.js';
import { AiopsIncidentsRepository } from '../repositories/aiops-incidents.repository.js';
import { AiopsRemediationService } from './aiops-remediation.service.js';

export interface AiopsIncidentListResponse {
  items: AiopsIncidentDto[];
  summary: {
    total: number;
    pending: number;
    approved: number;
    rejected: number;
    firing: number;
    resolved: number;
  };
}

const ListQuerySchema = z
  .object({
    limit: z
      .union([z.literal(''), z.coerce.number().int().min(1).max(200)])
      .optional()
      .transform((v) => (typeof v === 'number' ? v : 100)),
    approval_status: z.union([z.literal(''), z.enum(AIOPS_APPROVAL_STATUSES)]).optional(),
    alert_status: z.union([z.literal(''), z.enum(AIOPS_ALERT_STATUSES)]).optional(),
    severity: z.union([z.literal(''), z.enum(AIOPS_SEVERITIES)]).optional(),
    domain: z.union([z.literal(''), z.enum(AIOPS_DOMAINS)]).optional(),
    search: z.string().optional(),
  })
  .strict();

@Injectable()
export class AiopsIncidentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AiopsIncidentsRepository,
    private readonly audit: AuditService,
    @Optional() private readonly remediation?: AiopsRemediationService,
  ) {}

  async list(query: Record<string, unknown>): Promise<AiopsIncidentListResponse> {
    const parsed = ListQuerySchema.safeParse(query);
    if (!parsed.success) throw new ApiError('invalid_request');
    const q = parsed.data;

    const where: Prisma.AiopsIncidentWhereInput = {
      ...(q.approval_status ? { approval_status: q.approval_status } : {}),
      ...(q.alert_status ? { alert_status: q.alert_status } : {}),
      ...(q.severity ? { severity: q.severity } : {}),
      ...(q.domain ? { domain: q.domain } : {}),
    };
    if (q.search?.trim()) {
      const term = q.search.trim().slice(0, 128);
      where.OR = [
        { alert_name: { contains: term, mode: 'insensitive' } },
        { target_id: { contains: term, mode: 'insensitive' } },
        { server_id: { contains: term, mode: 'insensitive' } },
        { summary: { contains: term, mode: 'insensitive' } },
        { approval_id: { contains: term, mode: 'insensitive' } },
      ];
    }

    const rows = await this.prisma
      .$transaction((tx) => this.repo.list(tx, where, q.limit))
      .catch(throwDatabaseError);

    const items = rows.map(aiopsIncidentDto);
    return {
      items,
      summary: {
        total: items.length,
        pending: items.filter((i) => i.approvalStatus === 'pending').length,
        approved: items.filter((i) => i.approvalStatus === 'approved').length,
        rejected: items.filter((i) => i.approvalStatus === 'rejected').length,
        firing: items.filter((i) => i.alertStatus === 'firing').length,
        resolved: items.filter((i) => i.alertStatus === 'resolved').length,
      },
    };
  }

  async get(id: string): Promise<AiopsIncidentDto> {
    const incidentId = inventoryId(id);
    const row = await this.prisma
      .$transaction((tx) => this.repo.findById(tx, incidentId))
      .catch(throwDatabaseError);
    if (!row) throw new ApiError('not_found');
    return aiopsIncidentDto(row);
  }

  async recordFromAiops(input: RecordAiopsIncidentDto): Promise<AiopsIncidentDto> {
    const now = new Date();
    const approvalId = input.approvalId?.trim() || null;
    const approvalStatus = input.approvalStatus ?? (approvalId ? 'pending' : 'not_required');
    const alertStatus = input.alertStatus ?? 'firing';
    const domain = (input.domain ?? 'vm').trim().toLowerCase().slice(0, 32) || 'vm';

    const saved = await this.prisma
      .$transaction(async (tx) => {
        if (approvalId) {
          const existing = await this.repo.findByApprovalId(tx, approvalId);
          if (existing) {
            return this.repo.update(tx, existing.id, {
              alert_status: alertStatus,
              summary: input.summary,
              understanding: input.understanding ?? existing.understanding,
              proposed_resolution: input.proposedResolution ?? existing.proposed_resolution,
              expected_impact: input.expectedImpact ?? existing.expected_impact,
              telegram_message_id: input.telegramMessageId ?? existing.telegram_message_id,
              resolved_at: alertStatus === 'resolved' ? now : existing.resolved_at,
              updated_at: now,
            });
          }
        }
        return this.repo.create(tx, {
          id: randomUUID(),
          fingerprint: input.fingerprint.trim(),
          correlation_id: input.correlationId?.trim() || null,
          alert_name: input.alertName.trim(),
          domain,
          target_id: input.targetId.trim(),
          server_id: input.serverId.trim(),
          severity: input.severity,
          alert_status: alertStatus,
          strategy: input.strategy.trim(),
          summary: input.summary.trim(),
          understanding: input.understanding?.trim() || null,
          proposed_resolution: input.proposedResolution?.trim() || null,
          expected_impact: input.expectedImpact?.trim() || null,
          recommended_action_id: input.recommendedActionId?.trim() || null,
          evidence: (input.evidence ?? []).slice(0, 32),
          possible_causes: (input.possibleCauses ?? []).slice(0, 16),
          mcp_tools: (input.mcpTools ?? []).slice(0, 16),
          llm_provider: input.llmProvider?.trim() || 'none',
          llm_model: input.llmModel?.trim() || 'none',
          confidence: input.confidence ?? 0.75,
          approval_id: approvalId,
          approval_status: approvalStatus,
          telegram_message_id: input.telegramMessageId ?? null,
          resolved_at: alertStatus === 'resolved' ? now : null,
          created_at: now,
          updated_at: now,
        });
      })
      .catch(throwDatabaseError);

    return aiopsIncidentDto(saved);
  }

  async decideById(
    id: string,
    input: RecordApprovalDecisionDto,
    actor: UserPrincipal,
    requestId: string,
  ): Promise<AiopsIncidentDto> {
    const incidentId = inventoryId(id);
    const now = new Date();
    const decidedBy = (
      input.decidedBy?.trim() || (actor.display ? `${actor.display} (web)` : actor.subject)
    ).slice(0, 128);

    const updated = await this.prisma
      .$transaction(async (tx) => {
        const existing = await this.repo.findById(tx, incidentId);
        if (!existing) throw new ApiError('not_found');
        if (existing.approval_status !== 'pending') throw new ApiError('conflict');
        const row = await this.repo.update(tx, existing.id, {
          approval_status: input.decision,
          decided_by: decidedBy,
          decided_at: now,
          updated_at: now,
        });
        await this.audit.append(tx, {
          actor,
          operation: 'update',
          target: { type: 'aiops_incident', id: row.id },
          outcome: 'success',
          request_id: requestId,
          delta: { approval_status: row.approval_status, decided_by: decidedBy },
        });
        return row;
      })
      .catch(throwDatabaseError);

    if (input.decision === 'approved' && this.remediation) {
      return aiopsIncidentDto(await this.runAndPersistRemediation(updated, actor, requestId));
    }
    return aiopsIncidentDto(updated);
  }

  async decideByApprovalId(
    approvalId: string,
    input: RecordApprovalDecisionDto,
  ): Promise<AiopsIncidentDto> {
    const cleanApprovalId = approvalId.trim();
    if (!cleanApprovalId || cleanApprovalId.length > 64) throw new ApiError('invalid_request');
    const now = new Date();
    const decidedBy = (input.decidedBy?.trim() || 'telegram-admin').slice(0, 128);

    const updated = await this.prisma
      .$transaction(async (tx) => {
        const existing = await this.repo.findByApprovalId(tx, cleanApprovalId);
        if (!existing) throw new ApiError('not_found');
        if (existing.approval_status !== 'pending') throw new ApiError('conflict');
        return this.repo.update(tx, existing.id, {
          approval_status: input.decision,
          decided_by: decidedBy,
          decided_at: now,
          updated_at: now,
        });
      })
      .catch(throwDatabaseError);

    if (input.decision === 'approved' && this.remediation) {
      return aiopsIncidentDto(await this.runAndPersistRemediation(updated));
    }
    return aiopsIncidentDto(updated);
  }

  private async runAndPersistRemediation(
    incident: AiopsIncident,
    actor?: UserPrincipal,
    requestId?: string,
  ): Promise<AiopsIncident> {
    const exec = await this.remediation!.executeForIncident(incident);
    const now = new Date();
    return this.prisma
      .$transaction(async (tx) => {
        const row = await this.repo.update(tx, incident.id, {
          remediation_status: exec.status,
          remediation_command_id: exec.commandId,
          remediation_output: exec.output.slice(0, 2000),
          remediation_at: exec.executedAt,
          updated_at: now,
        });
        await this.audit.append(tx, {
          actor: actor ?? {
            kind: 'service',
            issuer: 'infrapulse',
            subject: incident.decided_by ?? 'telegram-admin',
          },
          operation: 'update',
          target: { type: 'aiops_incident', id: row.id },
          outcome: exec.status === 'failed' ? 'failed' : 'success',
          request_id: requestId ?? randomUUID(),
          delta: {
            remediation_action: row.recommended_action_id,
            remediation_status: exec.status,
            remediation_command_id: exec.commandId,
          },
        });
        return row;
      })
      .catch(throwDatabaseError);
  }

  async resolveByFingerprint(input: ResolveAiopsIncidentDto): Promise<{ resolved: number }> {
    const fp = input.fingerprint.trim();
    if (!fp) throw new ApiError('invalid_request');
    const result = await this.prisma
      .$transaction((tx) => this.repo.resolveByFingerprint(tx, fp, new Date()))
      .catch(throwDatabaseError);
    return { resolved: result.count };
  }
}
