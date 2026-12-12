# InfraPulse - Multi-Server Monitoring & AIOps System

InfraPulse is a cloud-native **Multi-Server Infrastructure Monitoring & AIOps Platform** built on **Grafana Alloy**, **Amazon Managed Service for Prometheus (AMP)**, **AWS Systems Manager (SSM)**, **Grafana 13**, **NestJS + Prisma (Neon PostgreSQL)**, and **SaSa AI (FastAPI + DeepSeek/Gemini + Lightweight In-Memory Runbook RAG + MCP + Telegram HITL)** orchestrated via **Terraform** and **Amazon ECS**.

---

## Architecture Overview

```mermaid
flowchart LR
  subgraph HybridVMs["Managed Hybrid VMs (Linux and Windows)"]
    VM1["Linux VM\nSSM Agent + Grafana Alloy\nnode_exporter + cAdvisor\ndocker-state.sh + ssl-certs.sh"]
    VM2["Windows VM\nSSM Agent + Grafana Alloy\nwindows_exporter\ndocker-state.ps1 + ssl-certs.ps1"]
  end

  subgraph AWS["AWS Cloud (ap-southeast-1)"]
    AMP["Amazon Managed Prometheus\n(SigV4 remote_write and Query)"]
    SSM["AWS Systems Manager\nHybrid Activations + Documents\nSecureString Parameters"]
    S3["S3 Bootstrap + S3 Files\n(1-line Installers and Dashboards)"]

    subgraph CentralECS["ECS on Central EC2 (Zero Inbound SG)"]
      Grafana["Grafana 13 + InfraPulse App Plugin\n16 Unified Alert Rules + SaSa Chat + Cloudflared"]
      Mgmt["Management Backend\nNestJS + Prisma + TLS Prober"]
      Aiops["AIOps Server (SaSa AI)\nFastAPI + Correlator + Jev + RAG + MCP + Predictive"]
    end
  end

  subgraph External["External Services"]
    Neon["Neon PostgreSQL\nInventory, SSL Targets,\nAIOps Incidents and Audit"]
    LLM["DeepSeek / Gemini API\n(RCA and Assistant Synthesis)"]
    TG["Telegram Bot\nAlerts, HITL Approve/Reject,\nChat and RESOLVED Notifications"]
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
  Aiops -->|Internal Service Token\nMCP Context and DB Sync| Mgmt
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

---

## SaSa AI Agent Architecture & Techniques

**SaSa AI** (`services/aiops-server/`) is InfraPulse's dedicated AIOps Agent backend. Instead of letting an LLM act as an unconstrained chatbot with direct infrastructure access, SaSa AI follows a **Hybrid Neuro-Symbolic (Guardrailed Agent)** design: **deterministic workflows** enforce authentication, safety, correlation, severity classification, query templates, and policy gates, while **AI models** handle unstructured root-cause synthesis and natural-language SRE assistance.

### Why SaSa AI Is Useful
- **Eliminates Alert Fatigue (Smart Alert Correlation):** When a single VM runs out of RAM and triggers `LinuxMemoryHigh`, `ContainerOOMKilled`, `ContainerStopped`, and `ContainerRestartLoop` at the same time, SaSa AI collapses them into one unified root-cause incident instead of spamming operators with separate alerts.
- **Evidence-Grounded Root Cause Analysis (RCA):** Rather than forwarding raw alert titles, SaSa AI queries live AMP telemetry and server/SSL metadata via MCP tools, retrieves matching operational runbooks, and outputs a structured RCA (`summary`, `understanding`, `possible_causes`, `proposed_resolution`, `expected_impact`, `prechecks`, `postchecks`, `rollback`).
- **Proactive Early Warnings (Predictive Monitoring):** Forecasts resource exhaustion (RAM/Disk approaching 95%) and detects abnormal same-hour CPU/Network spikes before hard outages occur.
- **Safe Human-in-the-Loop (HITL) Governance:** Separates low-risk allowlisted checks from medium-risk actions requiring Admin approval (via Telegram or Grafana Web UI) and hard-blocks autonomous execution on `CRITICAL` outages.
- **Conversational Fleet Observability (SaSa AI Assistant):** Engineers can ask questions in Vietnamese or English directly in Grafana (`SaSaAssistantPanel`) or Telegram (for example, *"VM nao dang ton RAM nhat 24h qua?"* or *"Which container restarted the most this week?"*) backed by live AMP analytics.

### Key Techniques Used
| Layer | Technique / Implementation | Purpose |
| :--- | :--- | :--- |
| **Input Guardrails** | `InputSanitizer` (`app/guardrails/sanitizer.py`) | Constant-time HMAC token verification, 6 regex prompt-injection filters, 4096-char field caps, and `<untrusted_telemetry>` prompt isolation. |
| **Cascade Correlation & Caching** | `SmartAlertCorrelator` + Tier-0 Dedup + Tier-1 Cache | Groups cascading firing alerts on the same host within a **120s sliding window** using a causal priority graph (`VMHostDown` = 100 > Host RAM/Disk/CPU = 85-95 > Container symptoms = 40-60); deduplicates identical fingerprints for **300s**. |
| **Decision & Policy Lock** | `JevDecisionClient` + `DeterministicPolicyGate` | Classifies domain (`vm` / `container` / `ssl`) and severity (`LOW` / `MEDIUM` / `CRITICAL`) via Jev API or built-in deterministic heuristics, then enforces hard allowlist and approval boundaries. |
| **Bounded MCP Tools** | `MCPToolRegistry` (`app/tools/mcp_tools.py`) | Executes **21 parameterized PromQL templates** over AWS AMP SigV4 (zero free-form LLM PromQL), fetches live VM/SSL context from `management-backend`, and runs safe `reprobe-ssl-target` checks. |
| **Knowledge Retrieval** | **Lightweight In-Memory RAG** (`app/rag/runbook_rag.py`) | 6-stage TF-IDF cosine similarity + metadata reranking pipeline over curated Markdown runbooks (details below). |
| **Predictive Analytics** | Pure-stdlib OLS Linear Regression + Same-Hour Z-Score (`app/predictive/monitor.py`) | Forecasts RAM/Disk time-to-exhaustion (`slope > 0.05/h`, `ETA <= 24h`) and flags same-hour CPU/Network spikes (`Z >= 3.0`, ratio `>= 2.2x`, abs delta `>= 10.0`). |
| **Interchangeable LLM Routing** | `ProviderRouter` (`app/providers/`) | Supports DeepSeek Cloud API (`deepseek-chat` / `deepseek-reasoner`), local Ollama inference, and automatic Gemini fallback, plus deterministic fallback RCA (`_build_fallback_rca`) so alerts are never dropped if an LLM is offline. |
| **Interactive Assistant** | `SaSaAssistant` (`app/chat/assistant.py`) | Bilingual (`vi`/`en`) intent and time-window parser routing to Fleet Top-K PromQL analytics, Predictive Scan, and Runbook RAG with LLM synthesis and deterministic fallback. |

### End-to-End SaSa AI Incident & HITL Pipeline

```mermaid
flowchart TD
  A["Grafana Alert Webhook\nPOST /api/v1/webhooks/grafana"] --> B["Stage 1: Auth and Guardrails\nHMAC Token + InputSanitizer"]
  B --> C["Stage 2: Smart Alert Correlator\n120s Window + Causal Priority Graph"]
  C --> D["Stage 3: Tier-0 Dedup (300s)\nand Tier-1 Response Cache"]
  D -->|"status == resolved"| R["Mark Resolved in DB\nNotify Telegram Recovery"]
  D -->|"status == firing"| E["Stage 4: Jev Decision Model\nDomain + Severity Classification"]
  E --> F["Stage 5: Deterministic Policy Gate\nHard Safety and Allowlist Lock"]

  F -->|"LOW (Allowlisted)"| G1["AUTO_EXECUTE_LOW\nSafe Diagnostic / SSL Reprobe"]
  F -->|"MEDIUM (or Non-Allowlisted)"| G2["HITL_APPROVAL\nRequires Admin Approval"]
  F -->|"CRITICAL"| G3["ESCALATE_CRITICAL\nRead-Only RCA, No Auto Execution"]

  G1 --> H["Stage 6: Live MCP Diagnostics (AMP SigV4 + Mgmt API)\nand Lightweight In-Memory Runbook RAG"]
  G2 --> H
  G3 --> H

  H --> I["Stage 7: ProviderRouter LLM Synthesis\nDeepSeek / Gemini Fallback / Ollama\n(Deterministic Fallback RCA on Error)"]
  I --> J["Stage 8: Persist to Neon DB via Management Backend\nand Deliver Alert / HITL Buttons to Telegram and Grafana UI"]
  J -->|"Admin Approves / Rejects"| K["Record Audit Decision\n(Idempotent DB Lock)"]
```

---

## Lightweight In-Memory RAG Pipeline

SaSa AI grounds every incident analysis and assistant answer in internal operational procedures using a **6-stage Lightweight In-Memory RAG** engine implemented in `services/aiops-server/app/rag/runbook_rag.py`.

### How the 6-Stage RAG Pipeline Works

```mermaid
flowchart LR
  subgraph Offline["Startup Indexing (Docs-as-Code)"]
    D1["7 Curated Runbooks\nservices/aiops-server/runbooks/*.md\n(20 Operational Sections)"] --> D2["Stage 1-2: Ingest and\nSemantic Markdown Chunking\n(Split by ## / ### Headings)"]
    D2 --> D3["Extract Structured Metadata\nDomain, OS, Signals,\nPrechecks, Postchecks, Rollback"]
    D3 --> D4["Stage 3: Build In-Memory\nTF-IDF Sparse Vector Index\nand Metadata Tag Index"]
  end

  subgraph Online["Query-Time Retrieval (Per Alert / Chat)"]
    Q1["Incoming Alert or\nUser SRE Question"] --> Q2["Stage 4: Query Formulation\nAlert Name + Domain + OS +\nService and Symptom Tokens"]
    Q2 --> Q3["Stage 5: Hybrid Scoring\nTF-IDF Cosine Similarity +\nMetadata Reranking Boosts"]
    D4 -.-> Q3
    Q3 --> Q4["Stage 6: Format Top-K Chunks\ngrounded_runbook_context Block"]
    Q4 --> Q5["Combine with Live MCP Telemetry\nand Send to LLM Provider"]
  end
```

### Curated Runbook Corpus (`services/aiops-server/runbooks/`)
At startup, `RunbookRAGPipeline` automatically scans and indexes all Markdown files under `services/aiops-server/runbooks/` (currently **7 files, 20 structured operational sections**):
- `linux-vm.md` — Linux CPU/PSI saturation, memory/swap pressure, disk space/I/O, host down.
- `windows-vm.md` — Windows CPU queue saturation, memory commit/pagefile, logical disk space, host down.
- `docker-containers.md` — Container OOMKilled/stopped, unhealthy/restart loop, CPU throttling/memory working set, read-only diagnostics.
- `ssl-certificates.md` — Expired or `<7d` critical certs, `7-28d` renewal warnings, external HTTPS probe & local x509 read errors.
- `smart-alert-cascades.md` — VM memory exhaustion or host outage cascading into multi-container failures.
- `predictive-exhaustion.md` — OLS exhaustion early warnings and same-hour Z-score CPU/network spike mitigation.
- `performance-load-testing.md` — Correlating k6/Locust load tests against real production regressions.

### Why Lightweight In-Memory RAG Today (and Future Upgrade Path)
- **Right-Sized for the Current Service Scope:** Because the platform currently monitors a focused set of infrastructure domains (Linux VM, Windows VM, Docker Containers, SSL) with a compact, curated runbook corpus (7 files / 20 sections), deploying a standalone Vector DB cluster would add unnecessary infrastructure cost and operational overhead.
- **High Precision on Exact Technical Identifiers:** AIOps incidents contain exact metric and error identifiers (`ContainerOOMKilled`, `node_memory_MemAvailable_bytes`, `x509_cert_not_after`). Combining **TF-IDF Cosine Similarity** with deterministic **Metadata Reranking** (`alert_keywords`, `domain`, `os_type`, `service_tags`) avoids semantic drift (for example, preventing a Windows runbook from being retrieved for a Linux incident) and runs in sub-millisecond latency with zero external embedding API calls.
- **Modular Evolution Path (Embedding Models + `pgvector`):** Because ingestion, chunking, indexing, retrieval, and prompt formatting are cleanly decoupled inside `RunbookRAGPipeline`, when the number of monitored services, SOP documents, and historical incident post-mortems scales to hundreds or thousands of documents, the indexing layer can be extended with **neural Embedding Models** (such as Gemini/OpenAI/local embeddings) stored in **`pgvector` directly inside the existing Neon PostgreSQL database** (or a dedicated Vector DB like Qdrant) for full Hybrid Dense + Sparse Retrieval without changing the agent orchestration or policy layers.

---

## Smart Alert Correlation & Predictive Monitoring Flow

```mermaid
flowchart LR
  subgraph Reactive["Smart Alert Correlation (120s Sliding Window)"]
    A1["LinuxMemoryHigh\n(Priority: 90)"] --> CORR["SmartAlertCorrelator\nGroup by server_id"]
    A2["ContainerOOMKilled\n(Priority: 60)"] --> CORR
    A3["ContainerStopped\n(Priority: 50)"] --> CORR
    A4["ContainerRestartLoop\n(Priority: 45)"] --> CORR
    CORR --> OUT1["1 Unified Root-Cause Incident\nRoot: LinuxMemoryHigh\n+ 3 Attached Symptoms\n(Auto-Escalated to CRITICAL)"]
  end

  subgraph Proactive["Predictive Monitoring (AMP Range Scan)"]
    P1["RAM / Disk Time Series\n(Last 24h)"] --> OLS["OLS Linear Regression\nslope > 0.05/h, ETA <= 24h"]
    P2["CPU / Network Time Series\n(Same-Hour Baseline)"] --> ZSC["Hourly Z-Score Guard\nZ >= 3.0, Ratio >= 2.2x"]
    OLS --> OUT2["Proactive Early Warning\nGrafana UI + Telegram"]
    ZSC --> OUT2
  end
```

---

## Provisioned Alert Rules & Severity Classification

InfraPulse provisions **16 Grafana Unified Alert Rules** (`observability/grafana/provisioning/alerting/`) targeting `infrapulse-amp` plus **2 Predictive Monitoring warning types**, all mapped to deterministic policy tiers in `JevDecisionClient` and `DeterministicPolicyGate`.

### 1. Grafana Unified Alert Rules (16 Rules)

#### VM Availability & Linux Hosts (`rules-vm.yml` - 5 Rules)
| Alert Rule | Trigger Condition | Duration (`for`) | Severity Tier | PolicyGate Strategy |
| :--- | :--- | :---: | :---: | :--- |
| `VMHostDown` | `up == 0` or no fresh heartbeat for > 3m (Linux/Windows) | `2m` | `CRITICAL` | `ESCALATE_CRITICAL` (Notify immediately, no auto-exec) |
| `LinuxCPUHigh` | Linux CPU usage > 85% (5m rate) | `5m` | `MEDIUM` | `HITL_APPROVAL` (RCA + Admin approval) |
| `LinuxMemoryHigh` | Linux RAM usage > 85% | `5m` | `MEDIUM` | `HITL_APPROVAL` (RCA + Admin approval) |
| `LinuxMemoryCritical` | Linux RAM usage > 95% (immediate OOM risk) | `3m` | `CRITICAL` | `ESCALATE_CRITICAL` (Notify immediately, no auto-exec) |
| `LinuxDiskLow` | Linux filesystem free space < 15% (`fstype!="rootfs"`) | `5m` | `MEDIUM` | `HITL_APPROVAL` (`cleanup-temp-directory` proposal) |

#### Windows Hosts (`rules-vm.yml` - 3 Rules)
| Alert Rule | Trigger Condition | Duration (`for`) | Severity Tier | PolicyGate Strategy |
| :--- | :--- | :---: | :---: | :--- |
| `WindowsCPUHigh` | Windows CPU usage > 85% (5m rate) | `5m` | `MEDIUM` | `HITL_APPROVAL` (RCA + Admin approval) |
| `WindowsMemoryHigh` | Windows physical RAM usage > 85% | `5m` | `MEDIUM` | `HITL_APPROVAL` (RCA + Admin approval) |
| `WindowsDiskLow` | Windows logical volume free space < 15% | `5m` | `MEDIUM` | `HITL_APPROVAL` (`cleanup-temp-directory` proposal) |

#### Docker Containers (`rules-containers.yml` - 4 Rules)
| Alert Rule | Trigger Condition | Duration (`for`) | Severity Tier | PolicyGate Strategy |
| :--- | :--- | :---: | :---: | :--- |
| `ContainerStopped` | `infrapulse_container_running == 0` | `2m` | `CRITICAL` | `ESCALATE_CRITICAL` (Notify immediately, no auto-exec) |
| `ContainerUnhealthy` | `infrapulse_container_health_code == 2` | `2m` | `MEDIUM` | `HITL_APPROVAL` (`restart-approved-container` proposal) |
| `ContainerOOMKilled` | `infrapulse_container_oom_killed == 1` | `0s` | `CRITICAL` | `ESCALATE_CRITICAL` (Immediate kernel OOM alert) |
| `ContainerRestartLoop` | `increase(infrapulse_container_restarts_total[15m]) >= 3` | `2m` | `MEDIUM` | `HITL_APPROVAL` (`restart-approved-container` proposal) |

#### SSL Certificates (`rules-ssl.yml` - 4 Rules)
| Alert Rule | Trigger Condition | Duration (`for`) | Severity Tier | PolicyGate Strategy |
| :--- | :--- | :---: | :---: | :--- |
| `SSLCertExpired` | Certificate remaining days < 0 | `1m` | `CRITICAL` | `ESCALATE_CRITICAL` (Notify immediately) |
| `SSLCertExpiringCritical` | Certificate remaining days `>= 0` and `< 7` | `5m` | `CRITICAL` | `ESCALATE_CRITICAL` (Urgent renewal escalation) |
| `SSLCertExpiringWarning` | Certificate remaining days `>= 7` and `< 28` | `5m` | `MEDIUM` | `HITL_APPROVAL` (Renewal guidance + optional reprobe) |
| `SSLProbeOrReadError` | `x509_read_errors > 0` (external HTTPS or local cert) | `5m` | `MEDIUM` | `HITL_APPROVAL` / safe `reprobe-ssl-target` verification |

### 2. Predictive Monitoring Early Warnings (2 Warning Types)
| Warning Type | Detection Algorithm | Severity Mapping |
| :--- | :--- | :--- |
| **Resource Exhaustion Forecast** | OLS linear regression on RAM/Disk (`slope_per_hour > 0.05`, threshold `95%`) | `LOW` (`12h < ETA <= 24h`), `MEDIUM` (`4h < ETA <= 12h`), `CRITICAL` (`ETA <= 4h` or `>= 95%`) |
| **Same-Hour Anomaly Spike** | Historical same-hour baseline comparison (`Z-score >= 3.0`, ratio `>= 2.2x`, abs delta `>= 10.0`) on CPU/Network | `MEDIUM` / `CRITICAL` (early Telegram & Grafana warning) |

### 3. Severity & Policy Gate Rules Summary
- **`LOW`:** Maintenance or low-risk alerts (e.g., `temp_cleanup`, `log_rotate`, `cache_warmup`, `reprobe-ssl-target`, or `12h < ETA <= 24h` forecasts). Auto-execution is only permitted if the action is explicitly in `ALLOWLISTED_LOW_RISK_ACTIONS`; otherwise, `DeterministicPolicyGate` automatically downgrades it to `HITL_APPROVAL`.
- **`MEDIUM`:** Resource pressure, container instability, or SSL warnings (`7-28d`). SaSa AI generates grounded RCA + expected impact and requests explicit Admin `Approve` / `Reject` via Telegram or Grafana UI.
- **`CRITICAL`:** Host outages, memory `> 95%`, container OOM/stopped, SSL `< 7d` or expired, or host alerts cascading into container OOM/stopped. `auto_execute_allowed` is hard-locked to `False`; SaSa AI prioritizes immediate escalation and read-only RCA.
- **`RESOLVED`:** Recovery webhooks bypass LLM inference, close active incidents in Neon PostgreSQL (`resolved_at`), and send a `[RESOLVED]` recovery update to Telegram.

---

## Repository Structure

| Path | Description |
| :--- | :--- |
| `services/management-backend/` | NestJS 11 + Prisma control plane (VM inventory, SSM onboarding/decommission, SSL prober + AMP remote-write, AIOps incidents, approvals, and chat/predictive proxy APIs). |
| `services/aiops-server/` | FastAPI SaSa AI service (Grafana batch webhooks, Smart Alert Correlator, Jev/PolicyGate, AMP SigV4 + Management MCP tools, Lightweight In-Memory Runbook RAG, Predictive Monitoring, SaSa Assistant Chat, DeepSeek/Gemini router, Telegram HITL polling). |
| `services/aiops-server/runbooks/` | 7 curated SRE Markdown runbooks (20 structured sections with `Prechecks`, `Postchecks`, and `Rollback`) auto-indexed by `RunbookRAGPipeline`. |
| `apps/grafana-app/` | Grafana 13 App Plugin (Go Ed25519 signing backend proxy + React UI: `VMs`, `SSL Certificates`, `AIOps Incidents`, `SaSaAssistantPanel`, plus `infrapulse-inventory-datasource`). |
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
- **Hybrid Vector RAG Expansion:** Integrate neural embedding models with `pgvector` on Neon PostgreSQL alongside the existing TF-IDF + metadata reranker as the runbook and historical post-mortem corpus grows.
- **Backup Status Monitoring (Pillar 4):** Collect backup freshness, duration, size, and snapshot metrics (Restic / generic wrapper / Windows Server Backup) via Alloy textfile collector and visualize on a dedicated Grafana dashboard.
