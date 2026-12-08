"""SaSa AI Assistant Chat Engine (`app/chat/assistant.py`).

Powers conversational observability and SRE guidance across both:
- Grafana Assistant-style Chat UI (`POST /api/v1/assistant/chat` via Management Backend proxy)
- Telegram Authorized Admin Chat (`Update.message` webhook & long-polling)

Features:
1. Strict `InputSanitizer.inspect_text` prompt-injection and command-injection guardrails.
2. Automatic Vietnamese (`vi`) / English (`en`) language detection.
3. Deterministic intent + time-window parser routing to read-only Fleet Top-K PromQL
   templates (`query_fleet_analytics`), `PredictiveMonitor.scan_fleet`, and
   `RunbookRAGPipeline.retrieve` (including structured `prechecks`, `postchecks`, `rollback`).
4. Grounded LLM synthesis via `ProviderRouter` with a rich deterministic bilingual fallback
   when LLM providers are offline or unconfigured.
"""

from __future__ import annotations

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
from app.providers.base import BaseLLMProvider, InferenceRequest, ProviderError
from app.rag.runbook_rag import RunbookRAGPipeline, RunbookRetrievalResult
from app.tools.mcp_tools import MCPToolCallResult, MCPToolRegistry

_VI_DIACRITIC_RE = re.compile(
    r"[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]",
    re.IGNORECASE,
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
)

_FLEET_INTENTS: frozenset[str] = frozenset(
    {
        "top_ram_vms",
        "top_cpu_vms",
        "top_disk_vms",
        "top_container_restarts",
        "top_container_oom",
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


class ChatTurn(BaseModel):
    """Single historical conversation turn passed to SaSa AI Assistant."""

    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=4000)


class AssistantChatRequest(BaseModel):
    """Request payload for `POST /api/v1/assistant/chat`."""

    message: str = Field(min_length=1, max_length=2000)
    history: list[ChatTurn] = Field(default_factory=list, max_length=10)
    language: Literal["auto", "vi", "en"] = "auto"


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


class AssistantChatResponse(BaseModel):
    """Response payload for `POST /api/v1/assistant/chat` (locked contract with Grafana UI)."""

    answer: str
    detected_intent: str
    window: str | None = None
    promql_executed: list[str] = Field(default_factory=list)
    data_points: list[ChatDataPoint] = Field(default_factory=list)
    runbook_citations: list[RunbookCitation] = Field(default_factory=list)
    predictive_warnings: list[PredictiveWarning] = Field(default_factory=list)
    suggested_followups: list[str] = Field(default_factory=list)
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
    if re.search(r"\b30\s*(?:d|day|days|ngày|ngay)\b|tháng này|thang nay|tháng qua|thang qua|this month|last month|past month", lowered):
        return "30d"
    if re.search(r"\b7\s*(?:d|day|days|ngày|ngay)\b|tuần này|tuan nay|tuần qua|tuan qua|1\s*tuần|1\s*tuan|this week|last week|past week|weekly", lowered):
        return "7d"
    if re.search(r"\b24\s*(?:h|hr|hrs|hour|hours|giờ|gio)\b|\b1\s*(?:d|day|ngày|ngay)\b|hôm nay|hom nay|today|24h qua", lowered):
        return "24h"
    if re.search(r"\b6\s*(?:h|hr|hrs|hour|hours|giờ|gio)\b", lowered):
        return "6h"
    if re.search(r"\b1\s*(?:h|hr|hour|giờ|gio)\b|last hour|past hour|giờ qua|gio qua", lowered):
        return "1h"
    return default


def detect_intent(message: str) -> str:
    """Classify a natural-language observability question into a deterministic tool intent."""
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

    # Container restarts
    has_container = any(kw in lowered for kw in ("container", "docker", "pod"))
    has_restart = any(
        kw in lowered
        for kw in ("restart", "khởi động lại", "khoi dong lai", "crash", "loop", "unhealthy")
    )
    if has_container and has_restart:
        return "top_container_restarts"
    if "restart" in lowered and ("nhiều nhất" in lowered or "top" in lowered or "most" in lowered):
        return "top_container_restarts"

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

    return "general_sre"


class SaSaAssistant:
    """Conversational SRE & observability assistant grounded in AMP, PredictiveMonitor, and RAG."""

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
        if intent in {"top_container_restarts", "top_container_oom"} or any(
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
            "expiring_ssl_certs": "SSLCertExpiringWarning SSLCertExpired renewal",
            "predictive_scan": "PredictiveExhaustion AnomalySpike forecast exhaustion",
        }
        rag_query = message if intent in {"runbook_guidance", "general_sre"} else f"{message} {query_map.get(intent, '')}".strip()
        return domain, os_type, rag_query

    @staticmethod
    def _build_followups(intent: str, lang: Literal["vi", "en"]) -> list[str]:
        if lang == "vi":
            mapping: dict[str, list[str]] = {
                "top_ram_vms": [
                    "Dự báo tài nguyên RAM/Disk 24h tới",
                    "Container nào bị OOM trong 24h qua?",
                    "Hướng dẫn xử lý Linux Memory High",
                ],
                "top_cpu_vms": [
                    "VM nào đang tốn RAM nhất 24h qua?",
                    "Kiểm tra bất thường CPU/Network spike",
                    "Hướng dẫn phân biệt k6/Locust load test và sự cố thật",
                ],
                "top_disk_vms": [
                    "Dự báo tài nguyên ổ đĩa 24h tới",
                    "Hướng dẫn xử lý Linux Disk Low",
                    "VM nào đang tốn RAM nhất 24h qua?",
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
                "predictive_scan": [
                    "VM nào đang tốn RAM nhất 24h qua?",
                    "Ổ đĩa nào sắp đầy?",
                    "Hướng dẫn xử lý cảnh báo dự báo cạn kiệt tài nguyên",
                ],
                "runbook_guidance": [
                    "VM nào đang tốn RAM nhất 24h qua?",
                    "Container nào restart nhiều nhất tuần này?",
                    "Quét dự báo tài nguyên 24h",
                ],
            }
            return mapping.get(
                intent,
                [
                    "VM nào đang tốn RAM nhất 24h qua?",
                    "Container nào restart nhiều nhất tuần này?",
                    "Chứng chỉ SSL nào sắp hết hạn?",
                ],
            )

        mapping_en: dict[str, list[str]] = {
            "top_ram_vms": [
                "Run a 24h predictive exhaustion scan",
                "Which containers were OOMKilled in the last 24h?",
                "Show runbook for Linux Memory High",
            ],
            "top_cpu_vms": [
                "Which VMs used the most RAM in the last 24h?",
                "Check for CPU or network anomaly spikes",
                "Runbook for load testing vs real incidents",
            ],
            "top_disk_vms": [
                "Run a 24h predictive disk exhaustion scan",
                "Show runbook for Linux Disk Low",
                "Which VMs used the most RAM in the last 24h?",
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
            "predictive_scan": [
                "Which VMs used the most RAM in the last 24h?",
                "Which VM disks are filling up fastest?",
                "Show predictive exhaustion mitigation runbook",
            ],
        }
        return mapping_en.get(
            intent,
            [
                "Which VMs used the most RAM in the last 24h?",
                "Which containers restarted most this week?",
                "Which SSL certificates are expiring soon?",
            ],
        )

    @staticmethod
    def _build_deterministic_answer(
        *,
        intent: str,
        lang: Literal["vi", "en"],
        window: str | None,
        fleet_result: MCPToolCallResult | None,
        scan_report: PredictiveScanReport | None,
        rag_matches: list[RunbookRetrievalResult],
        data_points: list[ChatDataPoint],
    ) -> str:
        """Synthesize a rich, grounded Vietnamese or English response without needing a live LLM."""
        if intent in _FLEET_INTENTS:
            titles_vi = {
                "top_ram_vms": f"Top VM sử dụng RAM cao nhất ({window})",
                "top_cpu_vms": f"Top VM sử dụng CPU cao nhất ({window})",
                "top_disk_vms": f"Top VM có mức sử dụng ổ đĩa cao nhất ({window})",
                "top_container_restarts": f"Top Container restart nhiều nhất ({window})",
                "top_container_oom": f"Top Container ghi nhận sự kiện OOMKilled ({window})",
                "expiring_ssl_certs": "Danh sách chứng chỉ SSL sắp hết hạn sớm nhất",
            }
            titles_en = {
                "top_ram_vms": f"Top VMs by RAM Utilization ({window})",
                "top_cpu_vms": f"Top VMs by CPU Utilization ({window})",
                "top_disk_vms": f"Top VMs by Disk Utilization ({window})",
                "top_container_restarts": f"Top Restarting Containers ({window})",
                "top_container_oom": f"Top OOMKilled Containers ({window})",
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
                            if w.forecast_type == "exhaustion" and w.eta_hours is not None and w.slope_per_hour is not None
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
                    lines.append("- Hệ thống ổn định, chưa phát hiện xu hướng cạn kiệt tài nguyên hoặc spike bất thường.")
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
                "\"VM nào đang tốn RAM nhất 24h qua?\" hoặc \"Hướng dẫn xử lý Container OOMKilled\"."
            )
        return (
            "SaSa AI is ready to assist with InfraPulse observability (Linux/Windows VMs, Docker containers, "
            "SSL certificates, predictive exhaustion scans, and SRE runbooks). Try asking: "
            "\"Which VMs used the most RAM in the last 24h?\" or \"Runbook for Container OOMKilled\"."
        )

    async def _synthesize_with_llm(
        self,
        *,
        message: str,
        lang: Literal["vi", "en"],
        intent: str,
        window: str | None,
        history: list[dict[str, str]],
        promql_executed: list[str],
        data_points: list[ChatDataPoint],
        predictive_warnings: list[PredictiveWarning],
        rag_matches: list[RunbookRetrievalResult],
    ) -> tuple[str, str, str] | None:
        """Synthesize a concise grounded answer via `ProviderRouter`; returns `(answer, provider, model)` or None."""
        if self.llm_provider is None:
            return None

        lang_instruction = (
            "Respond in clear, concise Vietnamese (Tiếng Việt) tailored for SRE/DevOps operators."
            if lang == "vi"
            else "Respond in clear, concise English tailored for SRE/DevOps operators."
        )
        system_prompt = (
            f"You are {self.settings.AIOPS_AGENT_NAME}, the read-only Infrastructure Observability & SRE Assistant "
            f"for InfraPulse (AWS SSM + Grafana Alloy + Amazon Managed Prometheus).\n"
            f"- {lang_instruction}\n"
            "- Ground EVERY metric value, host name, container name, forecast, and runbook step strictly in the "
            "provided `<grounded_context>` block. Never fabricate numbers or shell commands.\n"
            "- If telemetry data is empty or degraded, state that honestly and reference the validated PromQL query.\n"
            "- Keep answers well-structured with short bullet points."
        )

        grounded_payload = {
            "detected_intent": intent,
            "window": window,
            "promql_executed": promql_executed,
            "data_points": [dp.model_dump() for dp in data_points],
            "predictive_warnings": [w.model_dump(mode="json") for w in predictive_warnings[:6]],
            "runbooks": [
                {
                    "chunk_id": m.chunk.chunk_id,
                    "title": m.chunk.title,
                    "source": m.chunk.source,
                    "action_id": m.chunk.action_id,
                    "prechecks": m.chunk.prechecks,
                    "postchecks": m.chunk.postchecks,
                    "rollback": m.chunk.rollback,
                }
                for m in rag_matches[:3]
            ],
        }
        history_lines = [
            f"{turn.get('role', 'user')}: {turn.get('content', '')}"
            for turn in history[-6:]
            if isinstance(turn, dict) and turn.get("content")
        ]
        user_sections = [
            f"User Question: {message}",
        ]
        if history_lines:
            user_sections.append("Recent Conversation:\n" + "\n".join(history_lines))
        user_sections.append(
            "<grounded_context>\n"
            + json.dumps(grounded_payload, ensure_ascii=False, indent=2)
            + "\n</grounded_context>"
        )

        req = InferenceRequest(
            system_prompt=system_prompt,
            user_prompt="\n\n".join(user_sections),
            temperature=0.15,
            max_tokens=768,
            response_json=False,
        )
        try:
            gen_params = inspect.signature(self.llm_provider.generate).parameters
            if "model_tier" in gen_params:
                resp = await self.llm_provider.generate(req, model_tier="lightweight")  # type: ignore[call-arg]
            else:
                resp = await self.llm_provider.generate(req)
            text = (resp.content or "").strip()
            if "</think>" in text:
                text = text.split("</think>", maxsplit=1)[1].strip()
            if not text:
                return None
            return text, resp.provider_name, resp.model_name
        except (ProviderError, Exception):
            return None

    async def chat(
        self,
        message: str,
        *,
        history: list[dict[str, str]] | None = None,
        language: str = "auto",
    ) -> AssistantChatResponse:
        """Process a conversational question with guardrails, live MCP/Predictive/RAG grounding, and synthesis."""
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
        predictive_warnings: list[PredictiveWarning] = []
        fleet_result: MCPToolCallResult | None = None
        scan_report: PredictiveScanReport | None = None
        degraded = False

        # 1. Execute grounded read-only telemetry / predictive tools based on intent
        if intent in _FLEET_INTENTS:
            assert window is not None
            fleet_result = await self.mcp_tools.query_fleet_analytics(
                query_type=intent,
                window=window,
                top_k=5,
            )
            promql = str(fleet_result.data.get("promql") or "").strip()
            if promql:
                promql_executed.append(promql)
            if fleet_result.degraded:
                degraded = True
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
            if scan_report.degraded:
                degraded = True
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

        # 2. Retrieve grounded runbooks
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

        # 3. Synthesize answer via LLM provider with deterministic grounded fallback
        llm_out = await self._synthesize_with_llm(
            message=clean_message,
            lang=lang,
            intent=intent,
            window=window,
            history=sanitized_history,
            promql_executed=promql_executed,
            data_points=data_points,
            predictive_warnings=predictive_warnings,
            rag_matches=rag_matches,
        )
        if llm_out is not None:
            answer, provider_name, model_name = llm_out
        else:
            answer = self._build_deterministic_answer(
                intent=intent,
                lang=lang,
                window=window,
                fleet_result=fleet_result,
                scan_report=scan_report,
                rag_matches=rag_matches,
                data_points=data_points,
            )
            provider_name = "deterministic"
            model_name = "sasa-grounded-fallback"
            degraded = True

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
            provider=provider_name,
            model=model_name,
            degraded=degraded,
            latency_ms=latency_ms,
        )
