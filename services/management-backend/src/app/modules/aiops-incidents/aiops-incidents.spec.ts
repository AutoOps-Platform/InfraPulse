import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../common/errors.js';
import { AuditService } from '../audit/services/audit.service.js';
import { AiopsIncidentsService } from './services/aiops-incidents.service.js';
import { AiopsProxyService } from './services/aiops-proxy.service.js';
import { AiopsSettingsService } from './services/aiops-settings.service.js';
import {
  AiopsServiceOnly,
  AuthenticationGuard,
  UserOrAiopsRoles,
  UserRoles,
  type UserPrincipal,
} from '../auth/guards/auth.guard.js';

const ADMIN_ACTOR: UserPrincipal = {
  kind: 'user',
  issuer: 'infrapulse:grafana',
  subject: 'admin-1',
  context: 'grafana',
  role: 'Admin',
  display: 'Admin User',
};

describe('AiopsIncidentsService', () => {
  it('records, lists, approves, and resolves incidents in DB without executing remediation', async () => {
    const store = new Map<string, Record<string, unknown>>();
    const repo = {
      list: vi.fn(async () => [...store.values()]),
      findById: vi.fn(async (_tx, id: string) => store.get(id) ?? null),
      findByApprovalId: vi.fn(async (_tx, approvalId: string) =>
        [...store.values()].find((r) => r.approval_id === approvalId) ?? null,
      ),
      create: vi.fn(async (_tx, data: Record<string, unknown>) => {
        store.set(String(data.id), { ...data });
        return data;
      }),
      update: vi.fn(async (_tx, id: string, data: Record<string, unknown>) => {
        const next = { ...store.get(id)!, ...data };
        store.set(id, next);
        return next;
      }),
      resolveByFingerprint: vi.fn(async (_tx, fp: string, now: Date) => {
        let count = 0;
        for (const [k, row] of store.entries()) {
          if (row.fingerprint === fp && row.alert_status === 'firing') {
            store.set(k, { ...row, alert_status: 'resolved', resolved_at: now, updated_at: now });
            count += 1;
          }
        }
        return { count };
      }),
    };
    const prisma = { $transaction: vi.fn((fn: (tx: unknown) => unknown) => fn({})) };
    const audit = { append: vi.fn(async () => undefined) };

    const service = new AiopsIncidentsService(prisma as never, repo as never, audit as never);

    const created = await service.recordFromAiops({
      fingerprint: 'fp-ssl-1',
      alertName: 'SSLCertExpiringWarning',
      domain: 'ssl',
      targetId: 'api.infrapulse.local:443',
      serverId: 'ssl-linux-vm',
      severity: 'medium',
      strategy: 'request_hitl_approval',
      summary: 'SSL cert expiring in 14 days',
      recommendedActionId: 'reprobe-ssl-target',
      approvalId: 'apr-1234567890',
      approvalStatus: 'pending',
      llmProvider: 'deepseek',
      llmModel: 'deepseek-chat',
    });

    expect(created.approvalStatus).toBe('pending');
    expect(created.alertStatus).toBe('firing');

    const decided = await service.decideById(
      created.id,
      { decision: 'approved' },
      ADMIN_ACTOR,
      '11111111-1111-4111-8111-111111111111',
    );
    expect(decided.approvalStatus).toBe('approved');
    expect(decided.decidedBy).toBe('Admin User (web)');
    expect(audit.append).toHaveBeenCalledTimes(1);

    await expect(
      service.decideById(
        created.id,
        { decision: 'rejected' },
        ADMIN_ACTOR,
        '22222222-2222-4222-8222-222222222222',
      ),
    ).rejects.toMatchObject({ code: 'conflict' });

    const resolved = await service.resolveByFingerprint({ fingerprint: 'fp-ssl-1' });
    expect(resolved.resolved).toBe(1);

    const listed = await service.list({});
    expect(listed.summary).toEqual({
      total: 1,
      pending: 0,
      approved: 1,
      rejected: 0,
      firing: 0,
      resolved: 1,
    });
  });

  it('persists Tab 1 + Tab 2 settings to AWS SSM, hot-reloads aiops-server, and appends audit log', async () => {
    const prisma = { $transaction: vi.fn((fn: (tx: unknown) => unknown) => fn({})) };
    const audit = { append: vi.fn(async () => undefined) };
    const ssmMock = {
      isConfigured: vi.fn(() => true),
      getParameterNames: vi.fn(() => ({
        telegramChatIdParam: '/infrapulse/lab-20261118/aiops/telegram-admin-chat-id',
        runtimeSettingsParam: '/infrapulse/lab-20261118/aiops/runtime-settings',
      })),
      readSettings: vi.fn(async () => ({ telegramAdminChatId: '6401531618', botLanguage: 'vi' as const })),
      writeSettings: vi.fn(async () => ({
        ssmPersisted: true,
        updatedParameters: [
          '/infrapulse/lab-20261118/aiops/telegram-admin-chat-id',
          '/infrapulse/lab-20261118/aiops/runtime-settings',
        ],
      })),
    };

    const prevUrl = process.env.AIOPS_API_BASE_URL;
    const prevKey = process.env.AIOPS_INTERNAL_API_KEY;
    process.env.AIOPS_API_BASE_URL = 'http://127.0.0.1:8001';
    process.env.AIOPS_INTERNAL_API_KEY = 'internal-test-key';

    let currentUpstream = {
      telegram_admin_chat_id: '6401531618',
      bot_language: 'vi',
      telegram_notifications_enabled: true,
      telegram_approval_ttl_seconds: 86400,
      default_provider: 'deepseek',
      enable_provider_fallback: true,
      deepseek_model: 'deepseek-chat',
      deepseek_reasoning_model: 'deepseek-reasoner',
      gemini_model: 'gemini-2.5-flash',
      dedup_cooldown_seconds: 300,
      cache_ttl_seconds: 600,
      bot_token_configured: true,
      deepseek_key_configured: true,
      gemini_key_configured: false,
      telegram_polling_active: true,
      ssm_telegram_chat_id_param: '/infrapulse/lab-20261118/aiops/telegram-admin-chat-id',
      ssm_runtime_settings_param: '/infrapulse/lab-20261118/aiops/runtime-settings',
    };

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const target = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (target.endsWith('/api/v1/settings/runtime') && init?.method === 'PUT') {
        const rawBody = typeof init.body === 'string' ? init.body : '{}';
        const body = JSON.parse(rawBody) as Record<string, unknown>;
        currentUpstream = { ...currentUpstream, ...body };
        return new Response(JSON.stringify(currentUpstream), { status: 200 });
      }
      if (target.endsWith('/api/v1/settings/runtime')) {
        return new Response(JSON.stringify(currentUpstream), { status: 200 });
      }
      if (target.endsWith('/api/v1/settings/telegram/test')) {
        return new Response(JSON.stringify({ ok: true, sent_live: true, language: 'en' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    try {
      const proxy = new AiopsProxyService();
      const service = new AiopsSettingsService(
        prisma as never,
        audit as never,
        proxy,
        ssmMock,
      );

      const loaded = await service.getSettings();
      expect(loaded.ssmBacked).toBe(true);
      expect(loaded.telegramAdminChatId).toBe('6401531618');
      expect(loaded.botLanguage).toBe('vi');

      const updated = await service.updateSettings(
        {
          telegramAdminChatId: '6401531618, -1001234567890',
          botLanguage: 'en',
          telegramNotificationsEnabled: false,
          defaultProvider: 'gemini',
          dedupCooldownSeconds: 180,
          cacheTtlSeconds: 900,
        },
        ADMIN_ACTOR,
        '33333333-3333-4333-8333-333333333333',
      );
      expect(ssmMock.writeSettings).toHaveBeenCalledTimes(1);
      expect(updated.ssmPersisted).toBe(true);
      expect(updated.hotReloaded).toBe(true);
      expect(updated.telegramAdminChatId).toBe('6401531618,-1001234567890');
      expect(updated.botLanguage).toBe('en');
      expect(updated.defaultProvider).toBe('gemini');
      expect(audit.append).toHaveBeenCalledTimes(1);

      await expect(
        service.updateSettings(
          { telegramAdminChatId: 'invalid-id' },
          ADMIN_ACTOR,
          '44444444-4444-4444-8444-444444444444',
        ),
      ).rejects.toMatchObject({ code: 'invalid_request' });

      const tested = (await service.testTelegram({ message: 'ping' })) as Record<string, unknown>;
      expect(tested.ok).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      if (prevUrl === undefined) delete process.env.AIOPS_API_BASE_URL;
      else process.env.AIOPS_API_BASE_URL = prevUrl;
      if (prevKey === undefined) delete process.env.AIOPS_INTERNAL_API_KEY;
      else process.env.AIOPS_INTERNAL_API_KEY = prevKey;
    }
  });

  it('preserves remediation audit delta fields in AuditService.append', async () => {
    const appendRepo = vi.fn(async () => undefined);
    const audit = new AuditService({ append: appendRepo, list: vi.fn() } as never);
    await audit.append({} as never, {
      actor: ADMIN_ACTOR,
      operation: 'update',
      target: { type: 'aiops_incident', id: '55555555-5555-4555-8555-555555555555' },
      outcome: 'success',
      request_id: '66666666-6666-4666-8666-666666666666',
      delta: {
        remediation_action: 'restart-approved-service',
        remediation_status: 'succeeded',
        remediation_command_id: '77777777-7777-4777-8777-777777777777',
      },
    });
    expect(appendRepo).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        delta: {
          remediation_action: 'restart-approved-service',
          remediation_status: 'succeeded',
          remediation_command_id: '77777777-7777-4777-8777-777777777777',
        },
      }),
    );
  });
});

describe('AuthenticationGuard internal AIOps service token', () => {
  class DummyController {
    @AiopsServiceOnly()
    aiopsOnly() {}

    @UserOrAiopsRoles('Viewer', 'Operator', 'Admin')
    sharedRead() {}

    @UserRoles('Admin')
    adminOnly() {}
  }

  function makeContext(handler: (...args: unknown[]) => unknown, authHeader: string) {
    const req: Record<string, unknown> = {
      method: 'GET',
      path: '/api/v1/test',
      originalUrl: '/api/v1/test',
      headers: { authorization: authHeader },
      rawHeaders: ['Authorization', authHeader],
    };
    return {
      req,
      ctx: {
        getHandler: () => handler,
        getClass: () => DummyController,
        switchToHttp: () => ({ getRequest: () => req }),
      },
    };
  }

  it('allows valid internal token on aiops-only and shared MCP routes but rejects Admin-only routes', async () => {
    const verifier = { verify: vi.fn(async () => { throw new ApiError('unauthorized'); }) };
    const nonces = { reserve: vi.fn(async () => undefined) };
    const guard = new AuthenticationGuard(verifier as never, nonces as never, 'super-secret-token');

    const aiopsOnlyHandler = Object.getOwnPropertyDescriptor(DummyController.prototype, 'aiopsOnly')!.value as (...args: unknown[]) => unknown;
    const sharedReadHandler = Object.getOwnPropertyDescriptor(DummyController.prototype, 'sharedRead')!.value as (...args: unknown[]) => unknown;
    const adminOnlyHandler = Object.getOwnPropertyDescriptor(DummyController.prototype, 'adminOnly')!.value as (...args: unknown[]) => unknown;

    const c1 = makeContext(aiopsOnlyHandler, 'Bearer super-secret-token');
    expect(await guard.canActivate(c1.ctx as never)).toBe(true);

    const c2 = makeContext(sharedReadHandler, 'Bearer super-secret-token');
    expect(await guard.canActivate(c2.ctx as never)).toBe(true);

    const c3 = makeContext(adminOnlyHandler, 'Bearer super-secret-token');
    await expect(guard.canActivate(c3.ctx as never)).rejects.toMatchObject({ code: 'unauthorized' });

    const c4 = makeContext(aiopsOnlyHandler, 'Bearer wrong-token');
    await expect(guard.canActivate(c4.ctx as never)).rejects.toMatchObject({ code: 'unauthorized' });
  });
});
