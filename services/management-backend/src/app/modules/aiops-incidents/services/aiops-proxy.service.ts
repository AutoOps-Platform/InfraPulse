import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { z } from 'zod';
import { resolveAiopsUpstreamConfig } from '../../../../config/aiops.config.js';
import { ApiError } from '../../../common/errors.js';
import {
  AIOPS_CHAT_LANGUAGES,
  AIOPS_CHAT_ROLES,
  type AiopsChatRequestDto,
  type AiopsPredictiveScanRequestDto,
  type TestAiopsTelegramDto,
} from '../dto/aiops-incidents.dto.js';

const AIOPS_PROXY_TIMEOUT_MS = 65_000;

const ChatRequestSchema = z.object({
  message: z.string().trim().min(1).max(2000),
  history: z
    .array(
      z.object({
        role: z.enum(AIOPS_CHAT_ROLES),
        content: z.string().trim().min(1).max(4000),
      }),
    )
    .max(10)
    .optional(),
  language: z.enum(AIOPS_CHAT_LANGUAGES).optional(),
  reasoning_mode: z.boolean().optional(),
});

const PredictiveScanSchema = z.object({
  lookback_hours: z.number().int().min(1).max(168).optional(),
  notify_telegram: z.boolean().optional(),
});

const TestTelegramSchema = z.object({
  message: z.string().max(500).optional(),
});

@Injectable()
export class AiopsProxyService {
  async chat(input: AiopsChatRequestDto): Promise<unknown> {
    const parsed = ChatRequestSchema.safeParse(input);
    if (!parsed.success) throw new ApiError('invalid_request');
    return this.request('/api/v1/assistant/chat', 'POST', parsed.data);
  }

  async predictiveScan(input: AiopsPredictiveScanRequestDto = {}): Promise<unknown> {
    const parsed = PredictiveScanSchema.safeParse(input);
    if (!parsed.success) throw new ApiError('invalid_request');
    return this.request('/api/v1/predictive/scan', 'POST', parsed.data);
  }

  async listRunbooks(): Promise<unknown> {
    return this.request('/api/v1/runbooks', 'GET');
  }

  async testTelegram(input: TestAiopsTelegramDto = {}): Promise<unknown> {
    const parsed = TestTelegramSchema.safeParse(input);
    if (!parsed.success) throw new ApiError('invalid_request');
    const message = parsed.data.message?.trim();
    return this.request('/api/v1/settings/telegram/test', 'POST', message ? { message } : {});
  }

  async request(
    path: string,
    method: 'GET' | 'POST' | 'PUT',
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const { aiopsApiBaseUrl, aiopsInternalApiKey } = resolveAiopsUpstreamConfig();
    if (!aiopsApiBaseUrl) {
      throw new ServiceUnavailableException(
        'AIOps assistant upstream is not configured (AIOPS_API_BASE_URL is empty).',
      );
    }

    const headers: Record<string, string> = { Accept: 'application/json' };
    if (method === 'POST' || method === 'PUT') {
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
        ...(method === 'POST' || method === 'PUT' ? { body: JSON.stringify(body ?? {}) } : {}),
        signal: controller.signal,
        redirect: 'error',
      });
    } catch {
      throw new ServiceUnavailableException('AIOps assistant upstream request failed or timed out.');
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
      throw new ServiceUnavailableException('AIOps assistant upstream returned invalid JSON.');
    }
  }
}
