import { randomUUID } from 'node:crypto';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { resolveAiopsUpstreamConfig } from '../../../../config/app.config.js';
import type { Prisma } from '../../../../generated/prisma/client.js';
import { ApiError } from '../../../common/errors.js';
import { inventoryId } from '../../../common/pagination.js';
import { PrismaService, throwDatabaseError } from '../../../prisma/prisma.service.js';
import { AuditService } from '../../audit/services/audit.service.js';
import type { UserPrincipal } from '../../auth/guards/auth.guard.js';
import {
  AIOPS_ALERT_STATUSES,
  AIOPS_APPROVAL_STATUSES,
  AIOPS_CHAT_LANGUAGES,
  AIOPS_CHAT_ROLES,
  AIOPS_DOMAINS,
  AIOPS_SEVERITIES,
  aiopsIncidentDto,
  type AiopsChatRequestDto,
  type AiopsIncidentDto,
  type AiopsPredictiveScanRequestDto,
  type RecordAiopsIncidentDto,
  type RecordApprovalDecisionDto,
  type ResolveAiopsIncidentDto,
} from '../dto/aiops-incidents.dto.js';
import { AiopsIncidentsRepository } from '../repositories/aiops-incidents.repository.js';

const AIOPS_PROXY_TIMEOUT_MS = 65_000;
const AIOPS_CHAT_MAX_MESSAGE_LENGTH = 2000;
const AIOPS_CHAT_MAX_HISTORY_TURNS = 10;
const AIOPS_CHAT_MAX_TURN_LENGTH = 4000;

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

const ALLOWED_LIST_FILTERS = new Set([
  'limit',
  'approval_status',
  'alert_status',
  'severity',
  'domain',
  'search',
]);

@Injectable()
export class AiopsIncidentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AiopsIncidentsRepository,
    private readonly audit: AuditService,
  ) {}

  async list(query: Record<string, unknown>): Promise<AiopsIncidentListResponse> {
    for (const key of Object.keys(query)) {
      if (!ALLOWED_LIST_FILTERS.has(key)) throw new ApiError('invalid_request');
    }

    let limit = 100;
    if (query.limit !== undefined && query.limit !== '') {
      const parsed = Number(query.limit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
        throw new ApiError('invalid_request');
      }
      limit = parsed;
    }

    const where: Prisma.AiopsIncidentWhereInput = {};
    if (typeof query.approval_status === 'string' && query.approval_status) {
      if (!(AIOPS_APPROVAL_STATUSES as readonly string[]).includes(query.approval_status)) {
        throw new ApiError('invalid_request');
      }
      where.approval_status = query.approval_status;
    }
    if (typeof query.alert_status === 'string' && query.alert_status) {
      if (!(AIOPS_ALERT_STATUSES as readonly string[]).includes(query.alert_status)) {
        throw new ApiError('invalid_request');
      }
      where.alert_status = query.alert_status;
    }
    if (typeof query.severity === 'string' && query.severity) {
      if (!(AIOPS_SEVERITIES as readonly string[]).includes(query.severity)) {
        throw new ApiError('invalid_request');
      }
      where.severity = query.severity;
    }
    if (typeof query.domain === 'string' && query.domain) {
      if (!(AIOPS_DOMAINS as readonly string[]).includes(query.domain)) {
        throw new ApiError('invalid_request');
      }
      where.domain = query.domain;
    }
    if (typeof query.search === 'string' && query.search.trim()) {
      const q = query.search.trim().slice(0, 128);
      where.OR = [
        { alert_name: { contains: q, mode: 'insensitive' } },
        { target_id: { contains: q, mode: 'insensitive' } },
        { server_id: { contains: q, mode: 'insensitive' } },
        { summary: { contains: q, mode: 'insensitive' } },
        { approval_id: { contains: q, mode: 'insensitive' } },
      ];
    }

    const rows = await this.prisma
      .$transaction((tx) => this.repo.list(tx, where, limit))
      .catch(throwDatabaseError);

    const items = rows.map(aiopsIncidentDto);
    const summary = {
      total: items.length,
      pending: items.filter((i) => i.approvalStatus === 'pending').length,
      approved: items.filter((i) => i.approvalStatus === 'approved').length,
      rejected: items.filter((i) => i.approvalStatus === 'rejected').length,
      firing: items.filter((i) => i.alertStatus === 'firing').length,
      resolved: items.filter((i) => i.alertStatus === 'resolved').length,
    };
    return { items, summary };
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
      input.decidedBy?.trim() ||
      (actor.display ? `${actor.display} (web)` : actor.subject)
    ).slice(0, 128);

    const updated = await this.prisma
      .$transaction(async (tx) => {
        const existing = await this.repo.findById(tx, incidentId);
        if (!existing) throw new ApiError('not_found');
        if (existing.approval_status !== 'pending') {
          throw new ApiError('conflict');
        }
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
          delta: {
            approval_status: row.approval_status,
            decided_by: decidedBy,
          },
        });
        return row;
      })
      .catch(throwDatabaseError);

    return aiopsIncidentDto(updated);
  }

  async decideByApprovalId(
    approvalId: string,
    input: RecordApprovalDecisionDto,
  ): Promise<AiopsIncidentDto> {
    const cleanApprovalId = approvalId.trim();
    if (!cleanApprovalId || cleanApprovalId.length > 64) {
      throw new ApiError('invalid_request');
    }
    const now = new Date();
    const decidedBy = (input.decidedBy?.trim() || 'telegram-admin').slice(0, 128);

    const updated = await this.prisma
      .$transaction(async (tx) => {
        const existing = await this.repo.findByApprovalId(tx, cleanApprovalId);
        if (!existing) throw new ApiError('not_found');
        if (existing.approval_status !== 'pending') {
          throw new ApiError('conflict');
        }
        return this.repo.update(tx, existing.id, {
          approval_status: input.decision,
          decided_by: decidedBy,
          decided_at: now,
          updated_at: now,
        });
      })
      .catch(throwDatabaseError);

    return aiopsIncidentDto(updated);
  }

  async resolveByFingerprint(input: ResolveAiopsIncidentDto): Promise<{ resolved: number }> {
    const fp = input.fingerprint.trim();
    if (!fp) throw new ApiError('invalid_request');
    const now = new Date();
    const result = await this.prisma
      .$transaction((tx) => this.repo.resolveByFingerprint(tx, fp, now))
      .catch(throwDatabaseError);
    return { resolved: result.count };
  }

  async chat(input: AiopsChatRequestDto): Promise<unknown> {
    if (!input || typeof input.message !== 'string') {
      throw new ApiError('invalid_request');
    }
    const message = input.message.trim();
    if (message.length < 1 || message.length > AIOPS_CHAT_MAX_MESSAGE_LENGTH) {
      throw new ApiError('invalid_request');
    }

    let history: Array<{ role: 'user' | 'assistant'; content: string }> | undefined;
    if (input.history !== undefined) {
      if (!Array.isArray(input.history) || input.history.length > AIOPS_CHAT_MAX_HISTORY_TURNS) {
        throw new ApiError('invalid_request');
      }
      history = input.history.map((turn) => {
        if (
          !turn ||
          typeof turn !== 'object' ||
          typeof turn.role !== 'string' ||
          !(AIOPS_CHAT_ROLES as readonly string[]).includes(turn.role) ||
          typeof turn.content !== 'string'
        ) {
          throw new ApiError('invalid_request');
        }
        const content = turn.content.trim();
        if (content.length < 1 || content.length > AIOPS_CHAT_MAX_TURN_LENGTH) {
          throw new ApiError('invalid_request');
        }
        return { role: turn.role, content };
      });
    }

    let language: 'auto' | 'vi' | 'en' | undefined;
    if (input.language !== undefined) {
      if (
        typeof input.language !== 'string' ||
        !(AIOPS_CHAT_LANGUAGES as readonly string[]).includes(input.language)
      ) {
        throw new ApiError('invalid_request');
      }
      language = input.language;
    }

    let reasoningMode: boolean | undefined;
    if (input.reasoning_mode !== undefined) {
      if (typeof input.reasoning_mode !== 'boolean') {
        throw new ApiError('invalid_request');
      }
      reasoningMode = input.reasoning_mode;
    }

    const payload = {
      message,
      ...(history ? { history } : {}),
      ...(language ? { language } : {}),
      ...(reasoningMode !== undefined ? { reasoning_mode: reasoningMode } : {}),
    };
    return this.proxyAiops('/api/v1/assistant/chat', 'POST', payload);
  }

  async predictiveScan(input: AiopsPredictiveScanRequestDto = {}): Promise<unknown> {
    if (!input || typeof input !== 'object') {
      throw new ApiError('invalid_request');
    }
    const payload: Record<string, unknown> = {};
    if (input.lookback_hours !== undefined) {
      if (
        typeof input.lookback_hours !== 'number' ||
        !Number.isInteger(input.lookback_hours) ||
        input.lookback_hours < 1 ||
        input.lookback_hours > 168
      ) {
        throw new ApiError('invalid_request');
      }
      payload.lookback_hours = input.lookback_hours;
    }
    if (input.notify_telegram !== undefined) {
      if (typeof input.notify_telegram !== 'boolean') {
        throw new ApiError('invalid_request');
      }
      payload.notify_telegram = input.notify_telegram;
    }
    return this.proxyAiops('/api/v1/predictive/scan', 'POST', payload);
  }

  async listRunbooks(): Promise<unknown> {
    return this.proxyAiops('/api/v1/runbooks', 'GET');
  }

  private async proxyAiops(
    path: string,
    method: 'GET' | 'POST',
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const { aiopsApiBaseUrl, aiopsInternalApiKey } = resolveAiopsUpstreamConfig();
    if (!aiopsApiBaseUrl) {
      throw new ServiceUnavailableException(
        'AIOps assistant upstream is not configured (AIOPS_API_BASE_URL is empty).',
      );
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
    }
    if (aiopsInternalApiKey) {
      headers['X-AIOps-API-Key'] = aiopsInternalApiKey;
      headers.Authorization = `Bearer ${aiopsInternalApiKey}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AIOPS_PROXY_TIMEOUT_MS);
    timer.unref();

    let response: Response;
    try {
      response = await fetch(`${aiopsApiBaseUrl}${path}`, {
        method,
        headers,
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
        signal: controller.signal,
        redirect: 'error',
      });
    } catch {
      throw new ServiceUnavailableException(
        'AIOps assistant upstream request failed or timed out.',
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      if (response.status === 400 || response.status === 422) {
        throw new ApiError('invalid_request');
      }
      throw new ServiceUnavailableException(
        `AIOps assistant upstream returned HTTP ${response.status}.`,
      );
    }

    try {
      return await response.json();
    } catch {
      throw new ServiceUnavailableException(
        'AIOps assistant upstream returned invalid JSON.',
      );
    }
  }
}
