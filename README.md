# InfraPulse — Multi-Server Monitoring & AIOps System

InfraPulse is a cloud-native **Multi-Server Infrastructure Monitoring & AIOps Platform** built on **Grafana Alloy**, **Amazon Managed Service for Prometheus (AMP)**, **AWS Systems Manager (SSM)**, **Grafana 13**, **NestJS + Prisma (Neon PostgreSQL)**, and **SaSa AI (FastAPI + DeepSeek/Gemini + Runbook RAG + Telegram HITL)** orchestrated via **Terraform** and **Amazon ECS**.

---

## Architecture Overview

```mermaid
flowchart LR
  subgraph HybridVMs["Managed Hybrid VMs (Linux & Windows)"]
    VM1["Linux VM\nSSM Agent + Grafana Alloy\nnode_exporter + cAdvisor\ndocker-state.sh + ssl-certs.sh"]
    VM2["Windows VM\nSSM Agent + Grafana Alloy\nwindows_exporter\ndocker-state.ps1 + ssl-certs.ps1"]
  end

  subgraph AWS["AWS Cloud (ap-southeast-1)"]
    AMP["Amazon Managed Prometheus\n(SigV4 remote_write & Query)"]
    SSM["AWS Systems Manager\nHybrid Activations + Documents\nSecureString Parameters"]
    S3["S3 Bootstrap + S3 Files\n(1-line Installers & Dashboards)"]

    subgraph CentralECS["ECS on Central EC2 (Zero Inbound SG)"]
      Grafana["Grafana 13 + InfraPulse App Plugin\n16 Unified Alert Rules + Cloudflared"]
      Mgmt["Management Backend\nNestJS + Prisma + TLS Prober"]
      Aiops["AIOps Server (SaSa AI)\nFastAPI + Jev + RAG + MCP"]
    end
  end

  subgraph External["External Services"]
    Neon["Neon PostgreSQL\nInventory, SSL Targets,\nAIOps Incidents & Audit"]
    LLM["DeepSeek / Gemini API\n(RCA Generation)"]
    TG["Telegram Bot\nAlerts, HITL Approve/Reject\n& RESOLVED Notifications"]
  end

  VM1 -->|SigV4 remote_write| AMP
  VM2 -->|SigV4 remote_write| AMP
  VM1 <-->|Outbound HTTPS| SSM
  VM2 <-->|Outbound HTTPS| SSM

  Grafana -->|SigV4 Query| AMP
  Grafana -->|Ed25519 JWT| Mgmt
  Grafana -->|Alert Webhook + Bearer| Aiops

  Mgmt -->|Prisma SSL| Neon
  Mgmt -->|SigV4 remote_write| AMP
  Mgmt -->|CreateActivation / SendCommand| SSM
  Mgmt -->|Presigned URLs| S3

  Aiops -->|ECS Task Role SigV4 Query| AMP
  Aiops -->|Internal Service Token\nMCP Context & DB Sync| Mgmt
  Aiops -->|HTTPS Inference| LLM
  Aiops <-->|Outbound HTTPS Polling| TG
```

---

## Core Capabilities

### 1. Multi-Server Onboarding & Lifecycle (Linux & Windows)
- **Zero-SSH Hybrid Enrollment:** One-line S3 presigned bootstrap command registers any external Linux or Windows VM with AWS SSM Hybrid Activations and automatically deploys **Grafana Alloy** configured for SigV4 `remote_write` to AWS AMP.
- **Controlled Lifecycle:** Tracks onboarding generations, monitoring health (`Fresh` / `Stale` / `Offline`), graceful decommission (`InfraPulse-Decommission`), and permanent deletion with automatic SSM node deregistration.
- **Dashboards:** `InfraPulse Fleet`, `Linux Host (AMP)`, `Windows Host (AMP)`.

### 2. Docker Container Monitoring (Linux & Windows)
- **Linux:** `cAdvisor` + `systemd` `docker-state.sh` collector emitting container state, health, restart count, and OOM-killed flags via Alloy textfile collector.
- **Windows:** PowerShell `docker-state.ps1` over `\\.\pipe\docker_engine` (Scheduled Task `InfraPulse-DockerState`) for Windows Docker CE containers.
- **Dashboards:** `Docker Containers Overview` (`infrapulse-containers`) and `Docker Container Detail` (`infrapulse-container-detail`).

### 3. SSL Certificate Expiry Monitoring (External HTTPS & Local VM)
- **External HTTPS Endpoints:** Managed directly in the Grafana App UI (`SSL Certificates`), persisted in Neon PostgreSQL (`ssl_targets`), probed every 60 seconds via an SSRF-safe TLS prober, and pushed to AMP via native Prometheus Remote Write (`x509_cert_not_after`, `x509_cert_not_before`, `x509_read_errors`).
- **Local VM Certificates:** Automatically scanned every 5 minutes by `infrapulse-ssl-certs.timer` on Linux (`/etc/letsencrypt`, `/etc/nginx/ssl`, `/etc/apache2/ssl`, `/etc/infrapulse/certs`) and `InfraPulse-SslCerts` Scheduled Task on Windows (`Cert:\LocalMachine\My`, `WebHosting`).
- **Dashboard:** Grafana 13 port of template `13922` (`infrapulse-ssl`).

### 4. Alerting & AIOps Pipeline (SaSa AI + Human-in-the-Loop)
- **16 Provisioned Grafana Unified Alert Rules** targeting `infrapulse-amp`:
  - **VM (8):** `VMHostDown`, `LinuxCPUHigh`, `LinuxMemoryHigh`, `LinuxMemoryCritical`, `LinuxDiskLow`, `WindowsCPUHigh`, `WindowsMemoryHigh`, `WindowsDiskLow`
  - **Container (4):** `ContainerStopped`, `ContainerUnhealthy`, `ContainerOOMKilled`, `ContainerRestartLoop`
  - **SSL (4):** `SSLCertExpired`, `SSLCertExpiringCritical`, `SSLCertExpiringWarning`, `SSLProbeOrReadError`
- **Multi-Stage AIOps Orchestration (`services/aiops-server/`):**
  1. Prompt-injection guardrails & alert-storm deduplication/caching.
  2. **Jev Decision Model** (built-in multi-domain heuristic / optional API) + **Deterministic Policy Gate** (`Low` / `Medium` / `Critical`).
  3. **Live MCP Context Tools:** AWS SigV4 AMP PromQL queries (`amp_client.py`), live VM/SSL context & SSL reprobe via `management-backend`, and multi-stage **Runbook RAG** (`services/aiops-server/runbooks/`).
  4. **LLM RCA Generation:** DeepSeek Cloud API (`deepseek-chat` / `deepseek-reasoner`) with optional Gemini fallback (`ProviderRouter`).
  5. **Persistent Incident History & HITL Approvals:** Every analyzed incident, DeepSeek RCA, approval decision (`Approved` / `Rejected` from Telegram or Web UI), and `🟢 [RESOLVED]` recovery event is persisted in Neon PostgreSQL (`aiops_incidents`) and visible in the **AIOps Incidents** page inside the Grafana App Plugin.

---

## Repository Structure

| Path | Description |
| :--- | :--- |
| `services/management-backend/` | NestJS 11 + Prisma control plane (VM inventory, SSM onboarding/decommission, SSL prober + AMP remote-write, AIOps incidents & approvals DB APIs). |
| `services/aiops-server/` | FastAPI SaSa AI service (Grafana batch webhooks, Jev/PolicyGate, AMP SigV4 + Management MCP tools, Runbook RAG, DeepSeek/Gemini router, Telegram HITL polling & resolved notifications). |
| `apps/grafana-app/` | Grafana 13 App Plugin (Go Ed25519 signing backend proxy + React UI: `VMs`, `SSL Certificates`, `AIOps Incidents`, plus `infrapulse-inventory-datasource`). |
| `agents/ssm/` | SSM Document templates (`configure.json.tpl`, `cleanup.json.tpl`) and 1-line Linux/Windows bootstrap templates. |
| `observability/grafana/` | Canonical AMP dashboards (`dashboards/infrapulse/*.json`), datasource provisioning (`amp.yml`), and 16 Unified Alerting rules (`provisioning/alerting/*.yml`). |
| `deploy/` | Production multi-stage Dockerfiles (`aws-management.Dockerfile`, `aws-grafana.Dockerfile`, `aws-aiops.Dockerfile`) and release/dashboard build & S3 publish scripts. |
| `infra/terraform/` | Full AWS IaC: VPC/Zero-Ingress SG, AMP, S3 Bootstrap & S3 Files, Public ECR (`management`, `grafana`, `aiops`), SSM Documents/Presets, ECS on EC2 with persistent Grafana EBS & Cloudflare Tunnel. |

---

## Local Verification & Testing

### Management Backend (NestJS + Vitest)
```bash
pnpm --dir services/management-backend db:generate
pnpm --dir services/management-backend typecheck
pnpm --dir services/management-backend build
pnpm --dir services/management-backend test
```

### AIOps Server (FastAPI + Pytest)
```bash
cd services/aiops-server
uv run --with pyyaml pytest -q
```

### Grafana App Plugin (React + Go)
```bash
pnpm --dir apps/grafana-app build
pnpm --dir apps/grafana-app test
cd apps/grafana-app && go test -run 'TestManagement|TestSafeError|TestTrustedDestinations' ./pkg/...
```

### Terraform Syntax & Validation
```bash
terraform -chdir=infra/terraform fmt -check -recursive
terraform -chdir=infra/terraform validate
```

---

## AWS Deployment & Cost Control

All sensitive credentials (Neon DB URL, Grafana admin password, Cloudflare tunnel token, DeepSeek/Gemini API keys, Telegram bot token/chat ID, internal shared secrets) are stored exclusively as **AWS SSM `SecureString` parameters** and mounted into read-only `/run/secrets/*` volumes by per-task `secret-init` init containers. Never commit `.env*` or `infra/terraform/terraform.tfvars`.

- **Deploy / Resume central stack (EC2 + 3 ECS services):**
  ```bash
  terraform -chdir=infra/terraform apply
  ```
- **Pause compute costs (destroy EC2 & ECS while preserving Grafana EBS, AMP, S3 dashboards, ECR images, and SSM secrets):**
  ```bash
  terraform -chdir=infra/terraform destroy \
    -target='aws_ecs_service.service["grafana"]' \
    -target='aws_ecs_service.service["management"]' \
    -target='aws_ecs_service.service["aiops"]' \
    -target='aws_ecs_task_definition.service["grafana"]' \
    -target='aws_ecs_task_definition.service["management"]' \
    -target='aws_ecs_task_definition.service["aiops"]' \
    -target='aws_ecs_cluster.central' \
    -target='aws_volume_attachment.grafana' \
    -target='aws_instance.central'
  ```

---

## Roadmap
- **Automated HITL Remediation Execution:** Dispatch allowlisted recovery actions (`restart-approved-container`, `cleanup-temp-directory`, `restart-approved-service`) via AWS SSM `SendCommand` upon Admin approval.
- **Backup Status Monitoring (Pillar 4):** Collect backup freshness, duration, size, and snapshot metrics (Restic / generic wrapper / Windows Server Backup) via Alloy textfile collector and visualize on a dedicated Grafana dashboard.
