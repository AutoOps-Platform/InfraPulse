import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../common/errors.js';
import { AiopsIncidentsService } from './services/aiops-incidents.service.js';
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

    const c1 = makeContext(DummyController.prototype.aiopsOnly, 'Bearer super-secret-token');
    expect(await guard.canActivate(c1.ctx as never)).toBe(true);

    const c2 = makeContext(DummyController.prototype.sharedRead, 'Bearer super-secret-token');
    expect(await guard.canActivate(c2.ctx as never)).toBe(true);

    const c3 = makeContext(DummyController.prototype.adminOnly, 'Bearer super-secret-token');
    await expect(guard.canActivate(c3.ctx as never)).rejects.toMatchObject({ code: 'unauthorized' });

    const c4 = makeContext(DummyController.prototype.aiopsOnly, 'Bearer wrong-token');
    await expect(guard.canActivate(c4.ctx as never)).rejects.toMatchObject({ code: 'unauthorized' });
  });
});
