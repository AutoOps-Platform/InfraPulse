
"""SaSa AI Assistant Chat Engine (`app/chat/assistant.py`).
Powers conversational observability and SRE guidance across both:
- Grafana Assistant-style Chat UI (`POST /api/v1/assistant/chat` via Management Backend proxy)
- Telegram Authorized Admin Chat (`Update.message` webhook & long-polling)

Features:
1. Strict `InputSanitizer.inspect_text` prompt-injection and command-injection guardrails.
2. Automatic Vietnamese (`vi`) / English (`en`) language detection.
3. Native multi-turn Agentic Tool-Calling Loop (ReAct via OpenAI-compatible `tools` / `tool_calls`
   on DeepSeek & Gemini over `httpx`), empowering SaSa AI to autonomously reason across up to 4
   steps using 7 strictly read-only SRE tools (`list_servers`, `get_server_metrics`,
   `query_fleet_analytics`, `get_ssl_targets`, `list_recent_incidents`, `run_predictive_scan`,
   `search_runbooks`) while recording observable `reasoning_steps` for the UI.
4. Optional Deep Reasoning mode (`reasoning_mode=True` -> `deepseek-reasoner`) with compliant
   `reasoning_content` pass-back across tool-call turns.
5. Deterministic bilingual fallback when all LLM providers are offline or unconfigured.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import re
import time
from typing import Any, Literal

from pydantic import BaseModel, Field

from app.config import AIOpsSettings
from app.guardrails.sanitizer import InputSanitizer
from app.integrations.management_client import ManagementIncidentClient
from app.predictive.monitor import PredictiveMonitor, PredictiveScanReport, PredictiveWarning
from app.providers.base import BaseLLMProvider, InferenceRequest, ProviderError, ToolCallSpec
from app.rag.runbook_rag import RunbookRAGPipeline, RunbookRetrievalResult
from app.tools.mcp_tools import (
    ALLOWED_FLEET_WINDOWS,
    ALLOWLISTED_FLEET_TEMPLATES,
    MCPToolCallResult,
    MCPToolRegistry,
)

_VI_DIACRITIC_RE = re.compile(
    r"[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]",
    re.IGNORECASE,
)

_UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)

_VI_KEYWORDS: tuple[str, ...] = (
    "nào",
    "nao",
    "tốn",
    "ton",
    "nhất",
    "nhat",
    "tuần",
    "tuan",
    "qua",
    "hướng dẫn",
    "huong dan",
    "dự báo",
    "du bao",
    "sắp hết hạn",
    "sap het han",
    "ổ đĩa",
    "o dia",
    "chứng chỉ",
    "chung chi",
    "xử lý",
    "xu ly",
    "khắc phục",
    "khac phuc",
    "bất thường",
    "bat thuong",
    "hôm nay",
    "hom nay",
    "nhiều nhất",
    "nhieu nhat",
    "cao nhất",
    "cao nhat",
    "sắp đầy",
    "sap day",
    "tài nguyên",
    "tai nguyen",
    "liệt kê",
    "liet ke",
    "sự cố",
    "su co",
    "đang chạy",
    "dang chay",
)

_FLEET_INTENTS: frozenset[str] = frozenset(
    {
        "top_ram_vms",
        "top_cpu_vms",
        "top_disk_vms",
        "top_container_restarts",
        "top_container_oom",
        "running_containers",
        "expiring_ssl_certs",
    }
)

_WINDOW_TO_LOOKBACK_HOURS: dict[str, int] = {
    "1h": 6,
    "6h": 6,
    "24h": 24,
    "7d": 168,
    "30d": 168,
}

MAX_AGENT_ROUNDS = 4
MAX_TOOL_CALLS_PER_ROUND = 4

# OpenAI-compatible read-only function tool schemas exposed to DeepSeek / Gemini
_AGENT_TOOLS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "list_servers",
            "description": (
                "List all registered InfraPulse VMs (friendly name, server_id UUID, Linux/Windows platform, "
                "managed_node_id, monitoring_health) joined with live Amazon Managed Prometheus `up` heartbeat "
                "(fresh within 180s) to accurately determine which VMs are currently online or offline."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "status_filter": {
                        "type": "string",
                        "enum": ["all", "online", "offline"],
                        "description": "Filter VMs by live status (`all`, `online`, or `offline`).",
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 100,
                        "description": "Maximum number of VMs to return (default 50).",
                    },
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_server_metrics",
            "description": (
                "Inspect live metadata and full current telemetry metrics (heartbeat `up`, CPU %, RAM %, "
                "Swap %, Disk %, Load/PSI or Windows Processor Queue) for one specific VM. Accepts either "
                "the friendly VM name (e.g. `vm`, `vm2`) or its UUID `server_id`."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "server_id": {
                        "type": "string",
                        "description": "VM friendly name (e.g. `vm`, `vm2`) or UUID `server_id`.",
                    },
                    "os_type": {
                        "type": "string",
                        "enum": ["linux", "windows"],
                        "description": "Optional OS hint (`linux` or `windows`); auto-detected if omitted.",
                    },
                    "window_minutes": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 60,
                        "description": "Lookback window in minutes (default 15).",
                    },
                },
                "required": ["server_id"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "query_fleet_analytics",
            "description": (
                "Run a fleet-wide read-only AMP PromQL analytics query across all VMs, Docker containers, "
                "or SSL certificates: top RAM/CPU/Disk VMs, running/stopped containers (`running_containers`), "
                "top container restarts, OOMKilled containers, or soonest-expiring SSL certificates."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "query_type": {
                        "type": "string",
                        "enum": sorted(ALLOWLISTED_FLEET_TEMPLATES),
                        "description": "Which fleet analytics query template to run.",
                    },
                    "window": {
                        "type": "string",
                        "enum": sorted(ALLOWED_FLEET_WINDOWS),
                        "description": "Aggregation window (`1h`, `6h`, `24h`, `7d`, `30d`; default `24h`).",
                    },
                    "top_k": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 20,
                        "description": "Maximum number of results to return (default 10).",
                    },
                },
                "required": ["query_type"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_ssl_targets",
            "description": (
                "Retrieve configured external HTTPS and local VM SSL/TLS certificate targets and their "
                "live probe status, expiry timestamps, and certificate metadata."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "endpoint": {"type": "string", "description": "Optional endpoint filter (e.g. `example.com:443`)."},
                    "target_name": {"type": "string", "description": "Optional friendly target name filter."},
                    "server_id": {"type": "string", "description": "Optional server_id filter for local VM certs."},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_recent_incidents",
            "description": (
                "List recent AIOps incidents, root-cause summaries, firing/resolved states, and Telegram/Web "
                "HITL approval decisions stored in the InfraPulse management database."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 50,
                        "description": "Maximum number of recent incidents to return (default 10).",
                    },
                    "alert_status": {
                        "type": "string",
                        "enum": ["firing", "resolved"],
                        "description": "Optional filter by alert state (`firing` or `resolved`).",
                    },
                    "approval_status": {
                        "type": "string",
                        "enum": ["pending", "approved", "rejected", "not_required"],
                        "description": "Optional filter by HITL approval state.",
                    },
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "run_predictive_scan",
            "description": (
                "Run InfraPulse's Predictive Monitoring engine across the fleet: OLS linear regression "
                "for RAM/Disk exhaustion ETA forecasts and Z-score anomaly detection for CPU/Network spikes."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "lookback_hours": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 168,
                        "description": "Hours of historical time series to analyze (default 24).",
                    },
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "search_runbooks",
            "description": (
                "Search InfraPulse's internal SRE Runbooks via RAG to retrieve verified troubleshooting steps, "
                "Prechecks, Postchecks, Rollback plans, and allowlisted remediation action IDs."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Incident symptom, alert name, or topic to search."},
                    "domain": {
                        "type": "string",
                        "enum": ["vm", "container", "ssl"],
                        "description": "Optional domain filter.",
                    },
                    "os_type": {
                        "type": "string",
                        "enum": ["linux", "windows"],
                        "description": "Optional OS filter.",
                    },
                    "top_k": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 5,
                        "description": "Number of matching runbook chunks to retrieve (default 3).",
                    },
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "query_loki_logs",
            "description": (
                "Query centralized Docker container logs, Linux systemd/kernel warning & error logs, "
                "or Windows Event Logs from Grafana Loki. Accepts either a friendly VM name (e.g. `linux-01`) "
                "or UUID `server_id`, optional container/unit name, and optional keyword filter."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "server_id": {
                        "type": "string",
                        "description": "Optional VM friendly name (e.g. `linux-01`) or UUID `server_id`.",
                    },
                    "source": {
                        "type": "string",
                        "enum": ["all", "docker", "systemd", "windows"],
                        "description": "Log source (`docker`, `systemd`, `windows`, or `all`; default `all`).",
                    },
                    "container": {
                        "type": "string",
                        "description": "Optional Docker container name (e.g. `demo-web-2`).",
                    },
                    "unit": {
                        "type": "string",
                        "description": "Optional Linux systemd unit name (e.g. `docker.service`).",
                    },
                    "keyword": {
                        "type": "string",
                        "description": "Optional case-insensitive text keyword to filter log lines (e.g. `error`, `502`, `OOM`).",
                    },
                    "window_minutes": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 120,
                        "description": "Lookback window in minutes (default 30).",
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 80,
                        "description": "Maximum number of log lines to retrieve (default 40).",
                    },
                },
            },
        },
    },
]


class ChatTurn(BaseModel):
    """Single historical conversation turn passed to SaSa AI Assistant."""

    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=4000)


class AssistantChatRequest(BaseModel):
    """Request payload for `POST /api/v1/assistant/chat`."""

    message: str = Field(min_length=1, max_length=2000)
    history: list[ChatTurn] = Field(default_factory=list, max_length=10)
    language: Literal["auto", "vi", "en"] = "auto"
    reasoning_mode: bool = False


class ChatDataPoint(BaseModel):
    """Structured metric or forecast data point rendered in the Grafana Chat UI."""

    label: str
    value: float | int | str
    unit: str | None = None


class RunbookCitation(BaseModel):
    """Reference to a grounded internal SRE runbook chunk."""

    chunk_id: str
    title: str
    source: str
    action_id: str | None = None


class AgentReasoningStep(BaseModel):
    """Single observable reasoning or tool-execution step captured during the agentic loop."""

    step: int
    kind: Literal["tool_call", "thought"] = "tool_call"
    tool_name: str | None = None
    arguments: dict[str, Any] = Field(default_factory=dict)
    summary: str = ""
    status: Literal["ok", "degraded", "error"] = "ok"
    duration_ms: float = 0.0


class AssistantChatResponse(BaseModel):
    """Response payload for `POST /api/v1/assistant/chat` (contract with Grafana UI & Telegram)."""

    answer: str
    detected_intent: str
    window: str | None = None
    promql_executed: list[str] = Field(default_factory=list)
    data_points: list[ChatDataPoint] = Field(default_factory=list)
    runbook_citations: list[RunbookCitation] = Field(default_factory=list)
    predictive_warnings: list[PredictiveWarning] = Field(default_factory=list)
    suggested_followups: list[str] = Field(default_factory=list)
    reasoning_steps: list[AgentReasoningStep] = Field(default_factory=list)
    reasoning_summary: str | None = None
    provider: str = "deterministic"
    model: str = "sasa-grounded-fallback"
    degraded: bool = False
    latency_ms: float = 0.0


def detect_language(message: str, requested: str = "auto") -> Literal["vi", "en"]:
    """Detect Vietnamese vs English for user-facing responses."""
    if requested in {"vi", "en"}:
        return requested  # type: ignore[return-value]
    text = (message or "").strip()
    if _VI_DIACRITIC_RE.search(text):
        return "vi"
    lowered = f" {text.lower()} "
    for kw in _VI_KEYWORDS:
        if " " in kw:
            if kw in lowered:
                return "vi"
        elif re.search(rf"(?<!\w){re.escape(kw)}(?!\w)", lowered):
            return "vi"
    return "en"


def parse_time_window(message: str, *, default: str = "24h") -> str:
    """Extract an allowlisted PromQL window (`1h`, `6h`, `24h`, `7d`, `30d`) from free text."""
    lowered = (message or "").lower()
    if re.search(
        r"\b30\s*(?:d|day|days|ngày|ngay)\b|tháng này|thang nay|tháng qua|thang qua|this month|last month|past month",
        lowered,
    ):
        return "30d"
    if re.search(
        r"\b7\s*(?:d|day|days|ngày|ngay)\b|tuần này|tuan nay|tuần qua|tuan qua|1\s*tuần|1\s*tuan|this week|last week|past week|weekly",
        lowered,
    ):
        return "7d"
    if re.search(
        r"\b24\s*(?:h|hr|hrs|hour|hours|giờ|gio)\b|\b1\s*(?:d|day|ngày|ngay)\b|hôm nay|hom nay|today|24h qua",
        lowered,
    ):
        return "24h"
    if re.search(r"\b6\s*(?:h|hr|hrs|hour|hours|giờ|gio)\b", lowered):
        return "6h"
    if re.search(r"\b1\s*(?:h|hr|hour|giờ|gio)\b|last hour|past hour|giờ qua|gio qua", lowered):
        return "1h"
    return default


def detect_intent(message: str) -> str:
    """Classify a natural-language observability question into an intent label (also used for fallback)."""
    lowered = (message or "").lower().strip()

    # Slash commands (from Telegram or Chat UI)
    if lowered.startswith("/predict"):
        return "predictive_scan"
    if lowered.startswith("/runbooks") or lowered.startswith("/runbook"):
        return "runbook_guidance"

    # Explicit runbook / troubleshooting guidance takes precedence over raw telemetry rankings
    runbook_cues = (
        "runbook",
        "hướng dẫn",
        "huong dan",
        "xử lý",
        "xu ly",
        "cách khắc phục",
        "cach khac phuc",
        "khắc phục",
        "khac phuc",
        "how to fix",
        "how to handle",
        "how do i fix",
        "remediation",
        "playbook",
        "precheck",
        "postcheck",
        "rollback",
        "quy trình",
        "quy trinh",
        "triage",
    )
    if any(cue in lowered for cue in runbook_cues):
        return "runbook_guidance"

    # Predictive / anomaly / forecast scan
    predictive_cues = (
        "dự báo",
        "du bao",
        "predictive",
        "predict",
        "forecast",
        "bất thường",
        "bat thuong",
        "anomaly",
        "spike",
        "exhaustion",
        "sắp cạn",
        "sap can",
        "cảnh báo sớm",
        "canh bao som",
        "tăng đột biến",
        "tang dot bien",
    )
    if any(cue in lowered for cue in predictive_cues):
        return "predictive_scan"

    # SSL expiring certificates
    ssl_cues = (
        "ssl",
        "tls",
        "x509",
        "chứng chỉ",
        "chung chi",
        "certificate",
        "cert",
        "hết hạn",
        "het han",
        "expir",
    )
    if any(cue in lowered for cue in ssl_cues):
        return "expiring_ssl_certs"

    # Container OOMKilled
    if any(kw in lowered for kw in ("oom", "oomkilled", "out of memory", "exit 137")):
        return "top_container_oom"

    # Container restarts vs running containers
    has_container = any(kw in lowered for kw in ("container", "docker", "pod"))
    has_restart = any(
        kw in lowered
        for kw in ("restart", "khởi động lại", "khoi dong lai", "crash", "loop", "unhealthy")
    )
    if has_container and has_restart:
        return "top_container_restarts"
    if "restart" in lowered and ("nhiều nhất" in lowered or "top" in lowered or "most" in lowered):
        return "top_container_restarts"
    if has_container:
        return "running_containers"

    # Recent incidents / alerts
    if any(
        kw in lowered
        for kw in ("incident", "sự cố", "su co", "alert", "cảnh báo", "canh bao", "hitl", "duyệt", "duyet")
    ):
        return "recent_incidents"

    # Disk space
    if any(
        kw in lowered
        for kw in ("disk", "ổ đĩa", "o dia", "đĩa", "filesystem", "storage", "đầy", "sap day", "sắp đầy")
    ):
        return "top_disk_vms"

    # CPU
    if any(kw in lowered for kw in ("cpu", "vi xử lý", "vi xu ly", "load average", "processor")):
        return "top_cpu_vms"

    # RAM / Memory
    if any(kw in lowered for kw in ("ram", "memory", "bộ nhớ", "bo nho", "swap", "mem")):
        return "top_ram_vms"

    # VM / server inventory & online/offline status
    if any(
        kw in lowered
        for kw in (
            "online",
            "offline",
            "liệt kê",
            "liet ke",
            "danh sách",
            "danh sach",
            "bao nhiêu vm",
            "bao nhieu vm",
            "bao nhiêu server",
            "bao nhieu server",
            "list server",
            "list vm",
            "servers",
            "máy chủ",
            "may chu",
        )
    ):
        return "vm_inventory"

    return "general_sre"


def _strip_think_tags(text: str) -> tuple[str, str | None]:
    """Extract optional `<think>...</think>` reasoning block and return `(clean_text, thought)`."""
    if "<think>" in text and "</think>" in text:
        before, rest = text.split("<think>", maxsplit=1)
        thought, after = rest.split("</think>", maxsplit=1)
        cleaned = f"{before.strip()}\n{after.strip()}".strip()
        return cleaned, thought.strip() or None
    if "</think>" in text:
        thought, after = text.split("</think>", maxsplit=1)
        return after.strip(), thought.replace("<think>", "").strip() or None
    return text.strip(), None


class SaSaAssistant:
    """Conversational SRE & observability AI Agent grounded in AMP, Management DB, PredictiveMonitor, and RAG."""

    def __init__(
        self,
        settings: AIOpsSettings,
        llm_provider: BaseLLMProvider | None,
        mcp_tools: MCPToolRegistry,
        rag_pipeline: RunbookRAGPipeline,
        predictive_monitor: PredictiveMonitor,
        management_client: ManagementIncidentClient | None = None,
    ) -> None:
        self.settings = settings
        self.llm_provider = llm_provider
        self.mcp_tools = mcp_tools
        self.rag_pipeline = rag_pipeline
        self.predictive_monitor = predictive_monitor
        self.management_client = management_client

    @staticmethod
    def _infer_rag_hints(message: str, intent: str) -> tuple[str | None, str | None, str]:
        lowered = message.lower()
        domain: str | None = None
        if intent in {"top_container_restarts", "top_container_oom", "running_containers"} or any(
            k in lowered for k in ("container", "docker", "oom", "cadvisor")
        ):
            domain = "container"
        elif intent == "expiring_ssl_certs" or any(
            k in lowered for k in ("ssl", "tls", "cert", "x509", "chứng chỉ")
        ):
            domain = "ssl"
        else:
            domain = "vm"

        os_type: str | None = None
        if "windows" in lowered:
            os_type = "windows"
        elif "linux" in lowered:
            os_type = "linux"

        query_map = {
            "top_ram_vms": "LinuxMemoryHigh WindowsMemoryHigh memory swap pressure",
            "top_cpu_vms": "LinuxCPUHigh WindowsCPUHigh CPU saturation",
            "top_disk_vms": "LinuxDiskLow WindowsDiskLow disk cleanup",
            "top_container_restarts": "ContainerRestartLoop ContainerUnhealthy restart",
            "top_container_oom": "ContainerOOMKilled OOM exit code 137",
            "running_containers": "ContainerRestartLoop ContainerUnhealthy docker",
            "expiring_ssl_certs": "SSLCertExpiringWarning SSLCertExpired renewal",
            "predictive_scan": "PredictiveExhaustion AnomalySpike forecast exhaustion",
        }
        rag_query = (
            message
            if intent in {"runbook_guidance", "general_sre", "vm_inventory", "recent_incidents"}
            else f"{message} {query_map.get(intent, '')}".strip()
        )
        return domain, os_type, rag_query

    @staticmethod
    def _build_followups(intent: str, lang: Literal["vi", "en"]) -> list[str]:
        if lang == "vi":
            mapping: dict[str, list[str]] = {
                "vm_inventory": [
                    "VM nào đang tốn RAM và CPU nhất 24h qua?",
                    "Liệt kê các Docker container đang chạy trên fleet",
                    "Quét dự báo tài nguyên 24h tới",
                ],
                "top_ram_vms": [
                    "Dự báo tài nguyên RAM/Disk 24h tới",
                    "Container nào bị OOM trong 24h qua?",
                    "Hướng dẫn xử lý Linux Memory High",
                ],
                "top_cpu_vms": [
                    "VM nào đang tốn RAM nhất 24h qua?",
                    "Kiểm tra bất thường CPU/Network spike",
                    "Liệt kê các VM đang online",
                ],
                "top_disk_vms": [
                    "Dự báo tài nguyên ổ đĩa 24h tới",
                    "Hướng dẫn xử lý Linux Disk Low",
                    "VM nào đang tốn RAM nhất 24h qua?",
                ],
                "running_containers": [
                    "Container nào restart nhiều nhất tuần này?",
                    "Container nào bị OOM trong 24h qua?",
                    "Liệt kê các VM đang online",
                ],
                "top_container_restarts": [
                    "Container nào bị OOM trong tuần này?",
                    "Hướng dẫn xử lý Container Restart Loop",
                    "VM nào đang tốn RAM nhất 24h qua?",
                ],
                "top_container_oom": [
                    "Hướng dẫn xử lý Container OOMKilled",
                    "VM nào đang tốn RAM nhất 24h qua?",
                    "Container nào restart nhiều nhất tuần này?",
                ],
                "expiring_ssl_certs": [
                    "Hướng dẫn gia hạn chứng chỉ SSL",
                    "Kiểm tra dự báo tài nguyên toàn hệ thống",
                    "VM nào đang tốn RAM nhất 24h qua?",
                ],
                "recent_incidents": [
                    "Liệt kê các VM đang online",
                    "Quét dự báo tài nguyên 24h tới",
                    "Chứng chỉ SSL nào sắp hết hạn?",
                ],
                "predictive_scan": [
                    "VM nào đang tốn RAM nhất 24h qua?",
                    "Ổ đĩa nào sắp đầy?",
                    "Hướng dẫn xử lý cảnh báo dự báo cạn kiệt tài nguyên",
                ],
                "runbook_guidance": [
                    "Liệt kê các VM đang online",
                    "VM nào đang tốn RAM nhất 24h qua?",
                    "Quét dự báo tài nguyên 24h",
                ],
            }
            return mapping.get(
                intent,
                [
                    "Liệt kê các VM đang online",
                    "VM nào đang tốn RAM nhất 24h qua?",
                    "Quét dự báo tài nguyên 24h tới",
                ],
            )

        mapping_en: dict[str, list[str]] = {
            "vm_inventory": [
                "Which VMs used the most RAM and CPU in the last 24h?",
                "List running Docker containers across the fleet",
                "Run a 24h predictive fleet scan",
            ],
            "top_ram_vms": [
                "Run a 24h predictive exhaustion scan",
                "Which containers were OOMKilled in the last 24h?",
                "Show runbook for Linux Memory High",
            ],
            "top_cpu_vms": [
                "Which VMs used the most RAM in the last 24h?",
                "Check for CPU or network anomaly spikes",
                "List all online VMs",
            ],
            "top_disk_vms": [
                "Run a 24h predictive disk exhaustion scan",
                "Show runbook for Linux Disk Low",
                "Which VMs used the most RAM in the last 24h?",
            ],
            "running_containers": [
                "Which containers restarted most this week?",
                "Which containers were OOMKilled in the last 24h?",
                "List all online VMs",
            ],
            "top_container_restarts": [
                "Which containers were OOMKilled this week?",
                "Show runbook for ContainerRestartLoop",
                "Which VMs used the most RAM in the last 24h?",
            ],
            "top_container_oom": [
                "Show runbook for ContainerOOMKilled",
                "Which VMs used the most RAM in the last 24h?",
                "Which containers restarted most this week?",
            ],
            "expiring_ssl_certs": [
                "Show SSL certificate renewal runbook",
                "Run a 24h predictive fleet scan",
                "Which VMs used the most RAM in the last 24h?",
            ],
            "recent_incidents": [
                "List all online VMs",
                "Run a 24h predictive fleet scan",
                "Which SSL certificates are expiring soon?",
            ],
            "predictive_scan": [
                "Which VMs used the most RAM in the last 24h?",
                "Which VM disks are filling up fastest?",
                "Show predictive exhaustion mitigation runbook",
            ],
        }
        return mapping_en.get(
            intent,
            [
                "List all online VMs",
                "Which VMs used the most RAM in the last 24h?",
                "Run a 24h predictive fleet scan",
            ],
        )

    @staticmethod
    def _build_deterministic_answer(
        *,
        intent: str,
        lang: Literal["vi", "en"],
        window: str | None,
        fleet_result: MCPToolCallResult | None,
        servers_result: MCPToolCallResult | None,
        incidents_result: MCPToolCallResult | None,
        scan_report: PredictiveScanReport | None,
        rag_matches: list[RunbookRetrievalResult],
        data_points: list[ChatDataPoint],
    ) -> str:
        """Synthesize a rich, grounded Vietnamese or English response without needing a live LLM."""
        if intent == "vm_inventory" and servers_result is not None:
            servers = servers_result.data.get("servers") or []
            total = servers_result.data.get("total", len(servers))
            online_count = servers_result.data.get("online_count", 0)
            offline_count = servers_result.data.get("offline_count", 0)
            if lang == "vi":
                lines = [
                    f"🖥️ **Danh sách VM InfraPulse** (Tổng: **{total}** | Online: **{online_count}** | Offline: **{offline_count}**)"
                ]
                if servers:
                    for idx, srv in enumerate(servers, start=1):
                        badge = "🟢 Online" if srv.get("online") else "🔴 Offline"
                        plat = str(srv.get("platform") or "unknown").upper()
                        lines.append(
                            f"{idx}. `{srv.get('name')}` (`{srv.get('server_id')}`) — **{plat}** — {badge}"
                        )
                else:
                    lines.append("Chưa tìm thấy VM nào đang gửi dữ liệu hoặc đăng ký trong hệ thống.")
                return "\n".join(lines)

            lines = [
                f"🖥️ **InfraPulse VM Inventory** (Total: **{total}** | Online: **{online_count}** | Offline: **{offline_count}**)"
            ]
            if servers:
                for idx, srv in enumerate(servers, start=1):
                    badge = "🟢 Online" if srv.get("online") else "🔴 Offline"
                    plat = str(srv.get("platform") or "unknown").upper()
                    lines.append(
                        f"{idx}. `{srv.get('name')}` (`{srv.get('server_id')}`) — **{plat}** — {badge}"
                    )
            else:
                lines.append("No VMs were returned from management inventory or live AMP heartbeat.")
            return "\n".join(lines)

        if intent == "recent_incidents" and incidents_result is not None:
            items = incidents_result.data.get("items") or []
            if lang == "vi":
                lines = [f"🚨 **Sự cố AIOps gần đây ({len(items)} bản ghi)**"]
                if items:
                    for idx, inc in enumerate(items[:8], start=1):
                        lines.append(
                            f"{idx}. **{inc.get('alert_name')}** trên `{inc.get('target_id')}` "
                            f"[{inc.get('severity')}/{inc.get('alert_status')}] — Duyệt HITL: `{inc.get('approval_status')}`"
                        )
                else:
                    lines.append("Chưa có sự cố AIOps nào được ghi nhận.")
                return "\n".join(lines)

            lines = [f"🚨 **Recent AIOps Incidents ({len(items)})**"]
            if items:
                for idx, inc in enumerate(items[:8], start=1):
                    lines.append(
                        f"{idx}. **{inc.get('alert_name')}** on `{inc.get('target_id')}` "
                        f"[{inc.get('severity')}/{inc.get('alert_status')}] — HITL: `{inc.get('approval_status')}`"
                    )
            else:
                lines.append("No recent AIOps incidents recorded.")
            return "\n".join(lines)

        if intent in _FLEET_INTENTS:
            titles_vi = {
                "top_ram_vms": f"Top VM sử dụng RAM cao nhất ({window})",
                "top_cpu_vms": f"Top VM sử dụng CPU cao nhất ({window})",
                "top_disk_vms": f"Top VM có mức sử dụng ổ đĩa cao nhất ({window})",
                "top_container_restarts": f"Top Container restart nhiều nhất ({window})",
                "top_container_oom": f"Top Container ghi nhận sự kiện OOMKilled ({window})",
                "running_containers": "Danh sách Docker Container đang giám sát",
                "expiring_ssl_certs": "Danh sách chứng chỉ SSL sắp hết hạn sớm nhất",
            }
            titles_en = {
                "top_ram_vms": f"Top VMs by RAM Utilization ({window})",
                "top_cpu_vms": f"Top VMs by CPU Utilization ({window})",
                "top_disk_vms": f"Top VMs by Disk Utilization ({window})",
                "top_container_restarts": f"Top Restarting Containers ({window})",
                "top_container_oom": f"Top OOMKilled Containers ({window})",
                "running_containers": "Monitored Docker Containers",
                "expiring_ssl_certs": "Soonest-Expiring SSL Certificates",
            }
            header = titles_vi[intent] if lang == "vi" else titles_en[intent]
            lines = [f"**{header}**"]

            if data_points:
                for idx, dp in enumerate(data_points, start=1):
                    unit_suffix = f" {dp.unit}" if dp.unit else ""
                    lines.append(f"{idx}. `{dp.label}` — **{dp.value}{unit_suffix}**")
            elif fleet_result and fleet_result.degraded:
                if lang == "vi":
                    lines.append(
                        "Chưa có dữ liệu live từ Amazon Managed Prometheus (AMP đang chưa cấu hình hoặc tạm gián đoạn). "
                        "Truy vấn PromQL an toàn đã được tạo sẵn bên dưới để bạn kiểm tra trực tiếp trên Grafana Explore."
                    )
                else:
                    lines.append(
                        "No live series returned from Amazon Managed Prometheus (AMP is unconfigured or temporarily degraded). "
                        "The validated read-only PromQL query is attached below for direct inspection in Grafana Explore."
                    )
            else:
                if lang == "vi":
                    lines.append("Không phát hiện chuỗi dữ liệu bất thường nào trong khoảng thời gian đã chọn.")
                else:
                    lines.append("No matching metric series were returned for the requested window.")

            if rag_matches:
                top_rb = rag_matches[0].chunk
                if lang == "vi":
                    lines.append(
                        f"\n📘 **Runbook tham chiếu:** `{top_rb.title}` ({top_rb.source})"
                        + (f" — Hành động đề xuất: `{top_rb.action_id}`" if top_rb.action_id else "")
                    )
                else:
                    lines.append(
                        f"\n📘 **Referenced Runbook:** `{top_rb.title}` ({top_rb.source})"
                        + (f" — Recommended action: `{top_rb.action_id}`" if top_rb.action_id else "")
                    )
            return "\n".join(lines)

        if intent == "predictive_scan" and scan_report is not None:
            if lang == "vi":
                lines = [
                    f"🔮 **Báo cáo Dự báo & Bất thường ({scan_report.lookback_hours}h qua)**",
                    f"- Đã quét `{scan_report.scanned_hosts}` máy chủ | Phát hiện **{len(scan_report.warnings)}** cảnh báo sớm.",
                ]
                if scan_report.warnings:
                    for idx, w in enumerate(scan_report.warnings[:6], start=1):
                        detail = (
                            f"dự kiến đạt {w.threshold:.0f}% sau ~{w.eta_hours:.1f}h (+{w.slope_per_hour:.2f}/h)"
                            if w.forecast_type == "exhaustion"
                            and w.eta_hours is not None
                            and w.slope_per_hour is not None
                            else f"tăng đột biến z={w.z_score:.2f} so với baseline {w.baseline_mean:.1f}"
                            if w.z_score is not None and w.baseline_mean is not None
                            else w.message
                        )
                        lines.append(
                            f"{idx}. [{w.severity.value.upper()}] `{w.server_id}` (`{w.metric}` = {w.current_value:.1f}): {detail}"
                        )
                elif scan_report.degraded:
                    lines.append(f"- Ghi chú: {scan_report.summary}")
                else:
                    lines.append(
                        "- Hệ thống ổn định, chưa phát hiện xu hướng cạn kiệt tài nguyên hoặc spike bất thường."
                    )
                return "\n".join(lines)

            lines = [
                f"🔮 **Predictive Exhaustion & Anomaly Scan ({scan_report.lookback_hours}h lookback)**",
                f"- Scanned `{scan_report.scanned_hosts}` host(s) | Detected **{len(scan_report.warnings)}** early warning(s).",
            ]
            if scan_report.warnings:
                for idx, w in enumerate(scan_report.warnings[:6], start=1):
                    lines.append(f"{idx}. [{w.severity.value.upper()}] `{w.server_id}` — {w.message}")
            elif scan_report.degraded:
                lines.append(f"- Note: {scan_report.summary}")
            else:
                lines.append("- Fleet resources are stable with no exhaustion forecasts or Z-score spikes.")
            return "\n".join(lines)

        if rag_matches:
            top = rag_matches[0].chunk
            if lang == "vi":
                lines = [
                    f"📘 **Hướng dẫn xử lý theo Runbook: {top.title}** (`{top.source}`)",
                    f"- **Domain:** `{top.domain}` | **OS:** `{top.os_type}` | **Hành động đề xuất:** `{top.action_id or 'manual-review'}`",
                ]
                if top.prechecks:
                    lines.append("\n**Prechecks (Kiểm tra trước khi xử lý):**")
                    lines.extend(f"- {p}" for p in top.prechecks)
                if top.postchecks:
                    lines.append("\n**Postchecks (Kiểm tra sau khi xử lý):**")
                    lines.extend(f"- {p}" for p in top.postchecks)
                if top.rollback:
                    lines.append(f"\n**Rollback (Phương án hoàn tác):** {top.rollback}")
                if not top.prechecks and not top.postchecks:
                    lines.append(f"\n{top.content[:700]}")
                return "\n".join(lines)

            lines = [
                f"📘 **Runbook Guidance: {top.title}** (`{top.source}`)",
                f"- **Domain:** `{top.domain}` | **OS:** `{top.os_type}` | **Recommended Action:** `{top.action_id or 'manual-review'}`",
            ]
            if top.prechecks:
                lines.append("\n**Prechecks:**")
                lines.extend(f"- {p}" for p in top.prechecks)
            if top.postchecks:
                lines.append("\n**Postchecks:**")
                lines.extend(f"- {p}" for p in top.postchecks)
            if top.rollback:
                lines.append(f"\n**Rollback:** {top.rollback}")
            if not top.prechecks and not top.postchecks:
                lines.append(f"\n{top.content[:700]}")
            return "\n".join(lines)

        if lang == "vi":
            return (
                "SaSa AI sẵn sàng hỗ trợ phân tích hạ tầng InfraPulse (VM Linux/Windows, Docker Container, "
                "chứng chỉ SSL, dự báo cạn kiệt tài nguyên và Runbook SRE). Bạn có thể hỏi ví dụ: "
                "\"Liệt kê các VM đang online\", \"VM nào đang tốn RAM nhất 24h qua?\" hoặc "
                "\"Hướng dẫn xử lý Container OOMKilled\"."
            )
        return (
            "SaSa AI is ready to assist with InfraPulse observability (Linux/Windows VMs, Docker containers, "
            "SSL certificates, predictive exhaustion scans, and SRE runbooks). Try asking: "
            "\"List all online VMs\", \"Which VMs used the most RAM in the last 24h?\" or "
            "\"Runbook for Container OOMKilled\"."
        )

    @staticmethod
    def _build_agent_system_prompt(agent_name: str, lang: Literal["vi", "en"]) -> str:
        lang_instruction = (
            "Respond naturally in Vietnamese (Tiếng Việt) like a sharp, helpful senior SRE colleague."
            if lang == "vi"
            else "Respond naturally in English like a sharp, helpful senior SRE colleague."
        )
        return (
            f"You are {agent_name}, an autonomous read-only Infrastructure Observability & SRE AI Agent "
            f"for InfraPulse (AWS SSM + Grafana Alloy + Amazon Managed Prometheus + Neon Management DB).\n"
            f"- {lang_instruction}\n"
            "- You have live read-only tools (`list_servers`, `get_server_metrics`, `query_fleet_analytics`, "
            "`get_ssl_targets`, `list_recent_incidents`, `run_predictive_scan`, `search_runbooks`, `query_loki_logs`).\n"
            "- Think carefully about what real data you need BEFORE answering. You may invoke multiple tools "
            "in parallel or chain follow-up tools based on what you observe:\n"
            "  * Questions about which VMs exist / online / offline / fleet overview -> call `list_servers` "
            "(and optionally `query_fleet_analytics` or `get_server_metrics` to give rich operational insight).\n"
            "  * Questions about a specific VM by name (e.g. `vm`, `vm2`) -> call `get_server_metrics`.\n"
            "  * Questions about top RAM/CPU/Disk, running Docker containers, restarts, OOM, or SSL expiry -> "
            "call `query_fleet_analytics` (and `list_servers` if mapping server UUIDs to friendly names helps).\n"
            "  * Questions about container logs, systemd/kernel errors, Windows event errors, or crash details -> "
            "call `query_loki_logs`.\n"
            "  * Questions about alerts, incidents, or HITL approvals -> call `list_recent_incidents`.\n"
            "  * Questions about forecasts, trends, or anomalies -> call `run_predictive_scan`.\n"
            "  * Troubleshooting, remediation, prechecks/postchecks/rollback -> call `search_runbooks`.\n"
            "- For simple casual greetings or conceptual SRE questions that do not ask for live system state, "
            "answer warmly and concisely without unnecessary tool calls.\n"
            "- Ground EVERY live metric, server status, container, incident, and runbook step strictly in tool "
            "results — NEVER invent or guess live numbers. When reporting metrics, explain what they mean "
            "operationally (healthy vs elevated vs risky) rather than just echoing raw numbers.\n"
            "- Never leak internal JSON implementation keys like `data_points` or `detected_intent` in prose.\n"
            "- Format responses with clean Markdown (headings, bold highlights, bullet points, or compact tables)."
        )

    async def _execute_agent_tool(
        self,
        tool_call: ToolCallSpec,
        *,
        step_index: int,
        server_cache: dict[str, dict[str, Any]],
        promql_executed: list[str],
        data_points: list[ChatDataPoint],
        runbook_citations: list[RunbookCitation],
        predictive_warnings: list[PredictiveWarning],
        tools_used: list[str],
    ) -> tuple[str, AgentReasoningStep, bool]:
        """Execute one allowlisted read-only agent tool call and collect UI telemetry artifacts."""
        started = time.perf_counter()
        name = tool_call.name.strip()
        args = dict(tool_call.arguments or {})
        degraded_hit = False

        def _add_promql(expr: str | None) -> None:
            clean = str(expr or "").strip()
            if clean and clean not in promql_executed:
                promql_executed.append(clean)

        def _add_data_point(label: str, value: float | int | str, unit: str | None = None) -> None:
            if len(data_points) >= 24:
                return
            data_points.append(ChatDataPoint(label=label, value=value, unit=unit))

        def _add_citation(chunk: Any) -> None:
            if any(c.chunk_id == chunk.chunk_id for c in runbook_citations):
                return
            runbook_citations.append(
                RunbookCitation(
                    chunk_id=chunk.chunk_id,
                    title=chunk.title,
                    source=chunk.source,
                    action_id=chunk.action_id,
                )
            )

        def _friendly_label(raw_label: str, raw_server_id: str | None = None) -> str:
            sid = (raw_server_id or raw_label).lower()
            info = server_cache.get(sid)
            if info and info.get("name") and info["name"].lower() != sid:
                if raw_server_id and raw_label.startswith(raw_server_id):
                    return raw_label.replace(raw_server_id, str(info["name"]), 1)
                return f"{info['name']} ({raw_label})"
            return raw_label

        try:
            if name == "list_servers":
                status_filter = str(args.get("status_filter") or "all")
                limit = int(args.get("limit") or 50)
                res = await self.mcp_tools.list_servers(status_filter=status_filter, limit=limit)
                tools_used.append(name)
                _add_promql(res.data.get("promql"))
                degraded_hit = res.degraded
                servers = res.data.get("servers") or []
                for srv in servers:
                    sid = str(srv.get("server_id") or "")
                    sname = str(srv.get("name") or sid)
                    if sid:
                        server_cache[sid.lower()] = srv
                    if sname:
                        server_cache[sname.lower()] = srv
                    plat = str(srv.get("platform") or "unknown").upper()
                    _add_data_point(
                        label=f"{sname} ({plat})",
                        value="online" if srv.get("online") else "offline",
                        unit=str(srv.get("monitoring_health") or ""),
                    )
                summary = (
                    f"{res.data.get('returned_count', len(servers))} VM "
                    f"(online={res.data.get('online_count', 0)}, offline={res.data.get('offline_count', 0)})"
                )
                payload = {
                    "ok": res.success,
                    "degraded": res.degraded,
                    "source": res.source,
                    "total": res.data.get("total", 0),
                    "online_count": res.data.get("online_count", 0),
                    "offline_count": res.data.get("offline_count", 0),
                    "servers": servers,
                }

            elif name == "get_server_metrics":
                raw_target = InputSanitizer.inspect_text(
                    str(args.get("server_id") or ""),
                    field_name="server_id",
                )
                if not raw_target:
                    raise ValueError("`server_id` is required for `get_server_metrics`.")
                window_minutes = max(1, min(int(args.get("window_minutes") or 15), 60))
                requested_os = str(args.get("os_type") or "").strip().lower() or None

                # Resolve friendly VM name (e.g. `vm2`) -> canonical UUID & OS platform
                resolved_id = raw_target
                resolved_os = requested_os
                server_meta: dict[str, Any] = {}
                cached = server_cache.get(raw_target.lower())
                if cached:
                    resolved_id = str(cached.get("server_id") or raw_target)
                    server_meta = dict(cached)
                    if not resolved_os and cached.get("platform") in {"linux", "windows"}:
                        resolved_os = str(cached["platform"])

                if not _UUID_RE.match(resolved_id) or not resolved_os:
                    ctx_res = await self.mcp_tools.get_server_context(server_id=resolved_id)
                    if ctx_res.success and isinstance(ctx_res.data, dict):
                        server_meta = {**server_meta, **ctx_res.data}
                        if ctx_res.data.get("server_id"):
                            resolved_id = str(ctx_res.data["server_id"])
                        plat = str(ctx_res.data.get("platform") or ctx_res.data.get("os") or "").lower()
                        if not resolved_os and plat in {"linux", "windows"}:
                            resolved_os = plat

                effective_os = resolved_os if resolved_os in {"linux", "windows"} else "linux"
                metrics_res = await self.mcp_tools.query_domain_metrics(
                    domain="vm",
                    server_id=resolved_id,
                    os_type=effective_os,
                    window_minutes=window_minutes,
                )
                tools_used.append(name)
                degraded_hit = metrics_res.degraded

                compact_metrics: dict[str, Any] = {}
                display_name = str(server_meta.get("name") or raw_target)
                for tpl_name, entry in (metrics_res.data.get("metrics") or {}).items():
                    if not isinstance(entry, dict):
                        continue
                    _add_promql(entry.get("promql"))
                    val_series = ((entry.get("result") or {}).get("result") or [])
                    if isinstance(val_series, list) and val_series:
                        first_val = val_series[0].get("value")
                        if isinstance(first_val, (list, tuple)) and len(first_val) >= 2:
                            try:
                                num = round(float(first_val[1]), 2)
                                compact_metrics[tpl_name] = num
                                unit = "%" if tpl_name.endswith("_pct") else ""
                                _add_data_point(f"{display_name} • {tpl_name}", num, unit or None)
                            except (TypeError, ValueError):
                                compact_metrics[tpl_name] = first_val[1]
                    elif entry.get("error"):
                        compact_metrics[tpl_name] = {"error": entry["error"]}

                summary = f"{display_name} ({effective_os.upper()}): {len(compact_metrics)} metric(s)"
                payload = {
                    "ok": metrics_res.success,
                    "degraded": metrics_res.degraded,
                    "server": {
                        "name": display_name,
                        "server_id": resolved_id,
                        "platform": effective_os,
                        "monitoring_health": server_meta.get("monitoring_health"),
                        "managed_node_id": server_meta.get("managed_node_id"),
                    },
                    "metrics": compact_metrics,
                }

            elif name == "query_fleet_analytics":
                query_type = str(args.get("query_type") or "top_ram_vms").strip().lower()
                window = str(args.get("window") or "24h").strip().lower()
                if window not in ALLOWED_FLEET_WINDOWS:
                    window = "24h"
                top_k = max(1, min(int(args.get("top_k") or 10), 20))
                res = await self.mcp_tools.query_fleet_analytics(
                    query_type=query_type,
                    window=window,
                    top_k=top_k,
                )
                tools_used.append(name)
                _add_promql(res.data.get("promql"))
                degraded_hit = res.degraded
                items = res.data.get("items") or []
                enriched_items: list[dict[str, Any]] = []
                for item in items:
                    lbl = _friendly_label(str(item.get("label") or ""), item.get("server_id"))
                    enriched = {**item, "display_label": lbl}
                    enriched_items.append(enriched)
                    _add_data_point(lbl, item["value"], item.get("unit"))
                summary = f"{query_type} ({window}): {len(items)} kết quả"
                payload = {
                    "ok": res.success,
                    "degraded": res.degraded,
                    "source": res.source,
                    "query_type": query_type,
                    "window": window,
                    "unit": res.data.get("unit", ""),
                    "items": enriched_items,
                }

            elif name == "get_ssl_targets":
                res = await self.mcp_tools.get_ssl_target_context(
                    endpoint=args.get("endpoint"),
                    target_name=args.get("target_name"),
                    server_id=args.get("server_id"),
                )
                tools_used.append(name)
                degraded_hit = res.degraded
                targets = res.data.get("targets") or (
                    [res.data["matched_target"]] if res.data.get("matched_target") else []
                )
                summary = f"{len(targets)} SSL target(s)"
                payload = {
                    "ok": res.success,
                    "degraded": res.degraded,
                    "source": res.source,
                    "data": res.data,
                }

            elif name == "list_recent_incidents":
                res = await self.mcp_tools.list_recent_incidents(
                    limit=int(args.get("limit") or 10),
                    alert_status=args.get("alert_status"),
                    approval_status=args.get("approval_status"),
                )
                tools_used.append(name)
                degraded_hit = res.degraded
                items = res.data.get("items") or []
                summary = f"{len(items)} sự cố AIOps"
                payload = {
                    "ok": res.success,
                    "degraded": res.degraded,
                    "source": res.source,
                    "summary": res.data.get("summary") or {},
                    "items": items,
                }

            elif name == "run_predictive_scan":
                lookback_hours = max(1, min(int(args.get("lookback_hours") or 24), 168))
                report = await self.predictive_monitor.scan_fleet(lookback_hours=lookback_hours)
                tools_used.append(name)
                degraded_hit = report.degraded
                for w in report.warnings:
                    if not any(
                        existing.server_id == w.server_id and existing.metric == w.metric
                        for existing in predictive_warnings
                    ):
                        predictive_warnings.append(w)
                    unit_label = (
                        f"ETA {w.eta_hours:.1f}h"
                        if w.forecast_type == "exhaustion" and w.eta_hours is not None
                        else f"z={w.z_score:.1f}"
                        if w.z_score is not None
                        else w.forecast_type
                    )
                    _add_data_point(
                        f"{_friendly_label(w.server_id, w.server_id)} ({w.metric})",
                        round(w.current_value, 2),
                        unit_label,
                    )
                summary = f"Quét {report.scanned_hosts} host ({lookback_hours}h): {len(report.warnings)} cảnh báo sớm"
                payload = {
                    "ok": not report.degraded,
                    "degraded": report.degraded,
                    "lookback_hours": report.lookback_hours,
                    "scanned_hosts": report.scanned_hosts,
                    "summary": report.summary,
                    "warnings": [w.model_dump(mode="json") for w in report.warnings[:8]],
                }

            elif name == "search_runbooks":
                query = InputSanitizer.inspect_text(str(args.get("query") or ""), field_name="query")
                if not query:
                    raise ValueError("`query` is required for `search_runbooks`.")
                domain = str(args.get("domain") or "").strip().lower() or None
                os_type = str(args.get("os_type") or "").strip().lower() or None
                top_k = max(1, min(int(args.get("top_k") or 3), 5))
                matches = self.rag_pipeline.retrieve(
                    query,
                    os_type=os_type,
                    domain=domain,
                    top_k=top_k,
                )
                tools_used.append(name)
                for m in matches:
                    _add_citation(m.chunk)
                summary = f"Tìm thấy {len(matches)} runbook phù hợp"
                payload = {
                    "ok": True,
                    "runbooks": [
                        {
                            "chunk_id": m.chunk.chunk_id,
                            "title": m.chunk.title,
                            "source": m.chunk.source,
                            "domain": m.chunk.domain,
                            "os_type": m.chunk.os_type,
                            "action_id": m.chunk.action_id,
                            "prechecks": m.chunk.prechecks,
                            "postchecks": m.chunk.postchecks,
                            "rollback": m.chunk.rollback,
                            "excerpt": m.chunk.content[:650],
                        }
                        for m in matches
                    ],
                }

            elif name == "query_loki_logs":
                raw_target = str(args.get("server_id") or "").strip()
                resolved_id: str | None = None
                if raw_target:
                    clean_target = InputSanitizer.inspect_text(raw_target, field_name="server_id")
                    resolved_id = clean_target
                    cached = server_cache.get(clean_target.lower())
                    if cached and cached.get("server_id"):
                        resolved_id = str(cached["server_id"])
                    elif not _UUID_RE.match(clean_target):
                        ctx_res = await self.mcp_tools.get_server_context(server_id=clean_target)
                        if ctx_res.success and isinstance(ctx_res.data, dict) and ctx_res.data.get("server_id"):
                            resolved_id = str(ctx_res.data["server_id"])
                            server_cache[clean_target.lower()] = dict(ctx_res.data)
                            server_cache[resolved_id.lower()] = dict(ctx_res.data)

                source = str(args.get("source") or "all").strip().lower()
                container = str(args.get("container") or "").strip() or None
                unit = str(args.get("unit") or "").strip() or None
                keyword = str(args.get("keyword") or "").strip() or None
                window_minutes = max(1, min(int(args.get("window_minutes") or 30), 120))
                limit = max(1, min(int(args.get("limit") or 40), 80))

                res = await self.mcp_tools.query_loki_logs(
                    server_id=resolved_id,
                    source=source,
                    container=container,
                    unit=unit,
                    keyword=keyword,
                    window_minutes=window_minutes,
                    limit=limit,
                )
                tools_used.append(name)
                logql = str(res.data.get("logql") or "")
                if logql:
                    _add_promql(f"LogQL: {logql}")
                degraded_hit = res.degraded
                entries = res.data.get("entries") or []
                count = int(res.data.get("count") or len(entries))
                summary = (
                    f"Truy vấn Loki ({window_minutes}m): {count} dòng log"
                    if res.success
                    else f"Loki không khả dụng: {res.error or 'unconfigured'}"
                )
                payload = {
                    "ok": res.success,
                    "degraded": res.degraded,
                    "source": res.source,
                    "logql": logql,
                    "window_minutes": window_minutes,
                    "count": count,
                    "entries": entries[:40],
                    "error": res.error,
                }

            else:
                raise ValueError(f"Tool '{name}' is not in the read-only SaSa AI agent allowlist.")

            duration_ms = round((time.perf_counter() - started) * 1000.0, 1)
            step = AgentReasoningStep(
                step=step_index,
                kind="tool_call",
                tool_name=name,
                arguments=args,
                summary=summary,
                status="degraded" if degraded_hit else "ok",
                duration_ms=duration_ms,
            )
            return json.dumps(payload, ensure_ascii=False), step, degraded_hit

        except Exception as exc:
            duration_ms = round((time.perf_counter() - started) * 1000.0, 1)
            step = AgentReasoningStep(
                step=step_index,
                kind="tool_call",
                tool_name=name,
                arguments=args,
                summary=f"Lỗi: {exc}",
                status="error",
                duration_ms=duration_ms,
            )
            return json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), step, True

    async def _run_agentic_loop(
        self,
        *,
        message: str,
        lang: Literal["vi", "en"],
        history: list[dict[str, str]],
        reasoning_mode: bool,
        promql_executed: list[str],
        data_points: list[ChatDataPoint],
        runbook_citations: list[RunbookCitation],
        predictive_warnings: list[PredictiveWarning],
        reasoning_steps: list[AgentReasoningStep],
        tools_used: list[str],
    ) -> tuple[str, str, str, str | None, bool] | None:
        """Execute a multi-step native Tool-Calling (ReAct) loop via `ProviderRouter`."""
        if self.llm_provider is None:
            return None

        system_prompt = self._build_agent_system_prompt(self.settings.AIOPS_AGENT_NAME, lang)
        messages: list[dict[str, Any]] = [{"role": "system", "content": system_prompt}]
        for turn in history[-8:]:
            role = turn.get("role")
            content = turn.get("content")
            if role in {"user", "assistant"} and content:
                messages.append({"role": role, "content": content})
        messages.append({"role": "user", "content": message})

        model_tier = "reasoning" if reasoning_mode else "lightweight"
        max_tokens = 2048 if reasoning_mode else 1200
        gen_params = inspect.signature(self.llm_provider.generate).parameters
        server_cache: dict[str, dict[str, Any]] = {}
        reasoning_chunks: list[str] = []
        any_tool_degraded = False
        step_counter = 0

        for round_idx in range(MAX_AGENT_ROUNDS):
            allow_tools = round_idx < (MAX_AGENT_ROUNDS - 1)
            req = InferenceRequest(
                system_prompt=system_prompt,
                user_prompt=message,
                messages=messages,
                tools=_AGENT_TOOLS if allow_tools else None,
                tool_choice="auto" if allow_tools else None,
                temperature=0.25,
                max_tokens=max_tokens,
                response_json=False,
            )
            try:
                if "model_tier" in gen_params:
                    resp = await self.llm_provider.generate(req, model_tier=model_tier)  # type: ignore[call-arg]
                else:
                    resp = await self.llm_provider.generate(req)
            except (ProviderError, Exception):
                # If failure occurred before answering, let caller handle deterministic fallback
                return None

            raw_content = resp.content or ""
            cleaned_content, inline_thought = _strip_think_tags(raw_content)
            round_thought = resp.reasoning_content or inline_thought
            if round_thought:
                trimmed_thought = round_thought.strip()[:1600]
                reasoning_chunks.append(trimmed_thought)
                step_counter += 1
                reasoning_steps.append(
                    AgentReasoningStep(
                        step=step_counter,
                        kind="thought",
                        summary=trimmed_thought[:420],
                        status="ok",
                        duration_ms=resp.latency_ms,
                    )
                )

            if resp.tool_calls and allow_tools:
                bounded_calls = resp.tool_calls[:MAX_TOOL_CALLS_PER_ROUND]
                assistant_msg: dict[str, Any] = {
                    "role": "assistant",
                    "content": cleaned_content,
                    "tool_calls": [
                        {
                            "id": tc.id,
                            "type": "function",
                            "function": {
                                "name": tc.name,
                                "arguments": tc.raw_arguments,
                            },
                        }
                        for tc in bounded_calls
                    ],
                }
                # DeepSeek Reasoner requires passing `reasoning_content` back across tool-call sub-turns
                if resp.reasoning_content:
                    assistant_msg["reasoning_content"] = resp.reasoning_content
                messages.append(assistant_msg)

                start_idx = step_counter
                step_counter += len(bounded_calls)
                results = await asyncio.gather(
                    *(
                        self._execute_agent_tool(
                            tc,
                            step_index=start_idx + offset + 1,
                            server_cache=server_cache,
                            promql_executed=promql_executed,
                            data_points=data_points,
                            runbook_citations=runbook_citations,
                            predictive_warnings=predictive_warnings,
                            tools_used=tools_used,
                        )
                        for offset, tc in enumerate(bounded_calls)
                    )
                )
                for tc, (tool_json, step_obj, degraded_flag) in zip(bounded_calls, results):
                    reasoning_steps.append(step_obj)
                    if degraded_flag:
                        any_tool_degraded = True
                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": tc.id,
                            "content": tool_json,
                        }
                    )
                continue

            if cleaned_content:
                reasoning_summary = (
                    "\n\n".join(reasoning_chunks)[:4000] if reasoning_chunks else None
                )
                return (
                    cleaned_content,
                    resp.provider_name,
                    resp.model_name,
                    reasoning_summary,
                    any_tool_degraded,
                )

        return None

    async def chat(
        self,
        message: str,
        *,
        history: list[dict[str, str]] | None = None,
        language: str = "auto",
        reasoning_mode: bool = False,
    ) -> AssistantChatResponse:
        """Process a conversational question with guardrails, Agentic Tool-Calling Loop, and fallback."""
        started = time.perf_counter()

        clean_message = InputSanitizer.inspect_text(message, field_name="message")
        if not clean_message:
            raise ValueError("Chat message must not be empty.")

        sanitized_history: list[dict[str, str]] = []
        for idx, turn in enumerate((history or [])[-10:]):
            if not isinstance(turn, dict):
                continue
            role = str(turn.get("role") or "user").strip().lower()
            if role not in {"user", "assistant"}:
                role = "user"
            content = InputSanitizer.inspect_text(
                str(turn.get("content") or ""),
                field_name=f"history[{idx}].content",
            )
            if content:
                sanitized_history.append({"role": role, "content": content})

        lang = detect_language(clean_message, requested=language)
        intent = detect_intent(clean_message)
        window: str | None = (
            parse_time_window(clean_message, default="24h")
            if intent in _FLEET_INTENTS or intent == "predictive_scan"
            else None
        )

        promql_executed: list[str] = []
        data_points: list[ChatDataPoint] = []
        runbook_citations: list[RunbookCitation] = []
        predictive_warnings: list[PredictiveWarning] = []
        reasoning_steps: list[AgentReasoningStep] = []
        tools_used: list[str] = []

        # 1. Primary path: Native Agentic Tool-Calling Loop (ReAct) via LLM provider
        agent_out = await self._run_agentic_loop(
            message=clean_message,
            lang=lang,
            history=sanitized_history,
            reasoning_mode=reasoning_mode,
            promql_executed=promql_executed,
            data_points=data_points,
            runbook_citations=runbook_citations,
            predictive_warnings=predictive_warnings,
            reasoning_steps=reasoning_steps,
            tools_used=tools_used,
        )

        if agent_out is not None:
            answer, provider_name, model_name, reasoning_summary, tool_degraded = agent_out
            resolved_intent = intent
            if resolved_intent == "general_sre" and tools_used:
                if "list_servers" in tools_used:
                    resolved_intent = "vm_inventory"
                elif "run_predictive_scan" in tools_used:
                    resolved_intent = "predictive_scan"
                elif "list_recent_incidents" in tools_used:
                    resolved_intent = "recent_incidents"
                elif "search_runbooks" in tools_used:
                    resolved_intent = "runbook_guidance"
                else:
                    resolved_intent = "agentic_tool_use"

            latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
            return AssistantChatResponse(
                answer=answer,
                detected_intent=resolved_intent,
                window=window,
                promql_executed=promql_executed,
                data_points=data_points,
                runbook_citations=runbook_citations,
                predictive_warnings=predictive_warnings,
                suggested_followups=self._build_followups(resolved_intent, lang),
                reasoning_steps=reasoning_steps,
                reasoning_summary=reasoning_summary,
                provider=provider_name,
                model=model_name,
                degraded=tool_degraded,
                latency_ms=latency_ms,
            )

        # 2. Offline / Provider-Failure Deterministic Fallback (preserves 100% reliability without LLM)
        fleet_result: MCPToolCallResult | None = None
        servers_result: MCPToolCallResult | None = None
        incidents_result: MCPToolCallResult | None = None
        scan_report: PredictiveScanReport | None = None
        degraded = True

        if intent == "vm_inventory":
            servers_result = await self.mcp_tools.list_servers(status_filter="all")
            if servers_result.data.get("promql"):
                promql_executed.append(str(servers_result.data["promql"]))
            for srv in servers_result.data.get("servers") or []:
                plat = str(srv.get("platform") or "unknown").upper()
                data_points.append(
                    ChatDataPoint(
                        label=f"{srv.get('name')} ({plat})",
                        value="online" if srv.get("online") else "offline",
                        unit=str(srv.get("monitoring_health") or ""),
                    )
                )
        elif intent == "recent_incidents":
            incidents_result = await self.mcp_tools.list_recent_incidents(limit=10)
        elif intent in _FLEET_INTENTS:
            assert window is not None
            fleet_result = await self.mcp_tools.query_fleet_analytics(
                query_type=intent,
                window=window,
                top_k=5,
            )
            promql = str(fleet_result.data.get("promql") or "").strip()
            if promql:
                promql_executed.append(promql)
            for item in fleet_result.data.get("items") or []:
                if isinstance(item, dict) and "label" in item and "value" in item:
                    data_points.append(
                        ChatDataPoint(
                            label=str(item["label"]),
                            value=item["value"],
                            unit=item.get("unit"),
                        )
                    )
        elif intent == "predictive_scan":
            lookback_hours = _WINDOW_TO_LOOKBACK_HOURS.get(window or "24h", 24)
            scan_report = await self.predictive_monitor.scan_fleet(lookback_hours=lookback_hours)
            predictive_warnings = list(scan_report.warnings)
            for warning in predictive_warnings:
                unit_label = (
                    f"ETA {warning.eta_hours:.1f}h"
                    if warning.forecast_type == "exhaustion" and warning.eta_hours is not None
                    else f"z={warning.z_score:.1f}"
                    if warning.z_score is not None
                    else warning.forecast_type
                )
                data_points.append(
                    ChatDataPoint(
                        label=f"{warning.server_id} ({warning.metric})",
                        value=round(warning.current_value, 2),
                        unit=unit_label,
                    )
                )

        rag_domain, rag_os, rag_query = self._infer_rag_hints(clean_message, intent)
        top_k_rag = 3 if intent == "runbook_guidance" else 2
        rag_matches = self.rag_pipeline.retrieve(
            rag_query,
            os_type=rag_os,
            domain=rag_domain,
            top_k=top_k_rag,
        )
        runbook_citations = [
            RunbookCitation(
                chunk_id=m.chunk.chunk_id,
                title=m.chunk.title,
                source=m.chunk.source,
                action_id=m.chunk.action_id,
            )
            for m in rag_matches
        ]

        answer = self._build_deterministic_answer(
            intent=intent,
            lang=lang,
            window=window,
            fleet_result=fleet_result,
            servers_result=servers_result,
            incidents_result=incidents_result,
            scan_report=scan_report,
            rag_matches=rag_matches,
            data_points=data_points,
        )
        latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
        return AssistantChatResponse(
            answer=answer,
            detected_intent=intent,
            window=window,
            promql_executed=promql_executed,
            data_points=data_points,
            runbook_citations=runbook_citations,
            predictive_warnings=predictive_warnings,
            suggested_followups=self._build_followups(intent, lang),
            reasoning_steps=reasoning_steps,
            reasoning_summary=None,
            provider="deterministic",
            model="sasa-grounded-fallback",
            degraded=degraded,
            latency_ms=latency_ms,
        )
