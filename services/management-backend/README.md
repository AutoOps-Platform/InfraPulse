# InfraPulse Management Backend

NestJS (ESM) + Prisma/PostgreSQL control plane for InfraPulse:
- **Security**: Default-deny HTTP boundary with per-request Ed25519 JWT signing (method, URL target, SHA-256 raw body, single-use DB nonce) and internal AIOps service Bearer token.
- **Inventory & Audit**: Server inventory (`servers`) with atomic business audit logging (`audit_logs`).
- **Onboarding & Decommission**: One-time AWS SSM bootstrap scripts (direct download or ephemeral S3 presigned URL), DB-leased background worker (`OnboardingWorker`), Grafana Alloy configuration via SSM RunCommand, and Amazon Managed Prometheus (AMP) metric verification.
- **SSL Probing**: Periodic external HTTPS certificate probing (`ssl_targets`) with SigV4 Prometheus Remote Write to AMP.
- **AIOps Incidents & Remediation**: Incident persistence, Web/Telegram HITL approval, allowlisted SSM/SSL remediation, proxy to `aiops-server`, and runtime settings backed by AWS SSM Parameter Store.

## Development & Verification

Requires Node `24.20.0` and `pnpm@11.24.0`. Production container builds use `deploy/docker/aws-management.Dockerfile`.

```powershell
pnpm install --frozen-lockfile
pnpm db:validate
pnpm db:generate
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```
