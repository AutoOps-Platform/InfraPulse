"""Step 1–8 Orchestrator: SaSa AI Agent Pipeline (Phase 1 + Phase 2 + P0/P1 Production Hardening).

Coordinates the traceable execution pipeline:
Incoming Webhook -> Input Validation -> Guardrails -> Per-Alert Batch Processing
  -> Fingerprint Dedup (preserving cached PolicyDecision) & Cache Lookup
  -> Jev Decision Model -> Deterministic Policy Gate
  -> Domain-Aware MCP Read-Only Tools (AMP / Management API / SSL Context) & Multi-Stage RAG Retrieval
  -> Safe Allowlisted Execution (e.g., `reprobe-ssl-target`)
  -> ProviderRouter LLM Inference (DeepSeek <-> Gemini with model-tier routing) -> Output Validation
  -> Telegram HITL Approval / Notification -> Traceable WebhookProcessingResult
"""

from __future__ import annotations

import inspect
import json
import time
import uuid
from typing import Any

from app.agent.prompts import build_rca_user_prompt, build_system_prompt
from app.approvals.telegram import ApprovalRecord, TelegramChatMessage, TelegramHITLService
from app.chat.assistant import SaSaAssistant
from app.config import AIOpsSettings
from app.correlation.correlator import AlertCorrelator, CorrelationGroup
from app.decision.jev_client import JevDecisionClient
from app.decision.policy_gate import DeterministicPolicyGate
from app.guardrails.dedup import AlertDeduplicator, ResponseCache
from app.guardrails.sanitizer import GuardrailViolationError, InputSanitizer
from app.integrations.management_client import ManagementIncidentClient
from app.predictive.monitor import PredictiveMonitor
from app.providers.base import BaseLLMProvider, InferenceRequest, InferenceResponse, ProviderError
from app.providers.deepseek import DeepSeekProvider
from app.providers.gemini import GeminiProvider
from app.rag.runbook_rag import RunbookRAGPipeline
from app.schemas.alert import AlertItem, AlertStatus, AlertWebhookPayload
from app.schemas.decision import (
    ExecutionStrategy,
    JevDecisionRequest,
    PolicyDecision,
    SeverityTier,
)
from app.schemas.rca import (
    PipelineTraceMetadata,
    RCAReport,
    WebhookProcessingResult,
)
from app.tools.mcp_tools import MCPToolCallResult, MCPToolRegistry


class SaSaAgent:
    """Primary AIOps Agent orchestrating Jev, RAG, MCP Tools, LLM RCA, and Telegram HITL."""

    def __init__(
        self,
        settings: AIOpsSettings | None = None,
        *,
        llm_provider: BaseLLMProvider | None = None,
        jev_client: JevDecisionClient | None = None,
        policy_gate: DeterministicPolicyGate | None = None,
        deduplicator: AlertDeduplicator | None = None,
        response_cache: ResponseCache[RCAReport] | None = None,
        rag_pipeline: RunbookRAGPipeline | None = None,
        mcp_tools: MCPToolRegistry | None = None,
        telegram_service: TelegramHITLService | None = None,
        management_client: ManagementIncidentClient | None = None,
        correlator: AlertCorrelator | None = None,
        predictive_monitor: PredictiveMonitor | None = None,
        assistant: SaSaAssistant | None = None,
    ) -> None:
        self.settings = settings or AIOpsSettings.from_env()
        self._uses_default_provider = llm_provider is None
        self.llm_provider = llm_provider or self._create_default_provider()
        self.jev_client = jev_client or JevDecisionClient(self.settings)
        self.policy_gate = policy_gate or DeterministicPolicyGate()
        self.deduplicator = deduplicator or AlertDeduplicator(
            cooldown_seconds=self.settings.AIOPS_DEDUP_COOLDOWN_SECONDS,
            max_entries=self.settings.AIOPS_MAX_CACHE_ENTRIES,
        )
        self.response_cache = response_cache or ResponseCache[RCAReport](
            ttl_seconds=self.settings.AIOPS_CACHE_TTL_SECONDS,
            max_entries=self.settings.AIOPS_MAX_CACHE_ENTRIES,
        )
        self.rag_pipeline = rag_pipeline or RunbookRAGPipeline()
        self.mcp_tools = mcp_tools or self._create_default_mcp_tools()
        self.telegram_service = telegram_service or TelegramHITLService(self.settings)
        self.management_client = management_client or ManagementIncidentClient(self.settings)
        self.correlator = correlator or AlertCorrelator()
        self.predictive_monitor = predictive_monitor or PredictiveMonitor(
            amp_client=self.mcp_tools.amp_client
        )
        self.assistant = assistant or SaSaAssistant(
            settings=self.settings,
            llm_provider=self.llm_provider,
            mcp_tools=self.mcp_tools,
            rag_pipeline=self.rag_pipeline,
            predictive_monitor=self.predictive_monitor,
            management_client=self.management_client,
        )
        self._last_policy_by_fingerprint: dict[str, PolicyDecision] = {}

        if hasattr(self.telegram_service, "set_decision_hooks"):
            async def _persist_decision(record: ApprovalRecord) -> tuple[int, dict[str, Any] | None]:
                return await self.management_client.record_decision_by_approval(
                    approval_id=record.approval_id,
                    decision=record.status.value,
                    decided_by=f"telegram:{record.decided_by or 'admin'}",
                )

            async def _persist_fallback(
                approval_id: str,
                decision: str,
                decided_by: str,
            ) -> tuple[int, dict[str, Any] | None]:
                return await self.management_client.record_decision_by_approval(
                    approval_id=approval_id,
                    decision=decision,
                    decided_by=decided_by,
                )

            self.telegram_service.set_decision_hooks(
                on_decision=_persist_decision,
                on_decision_fallback=_persist_fallback,
            )

        if hasattr(self.telegram_service, "set_chat_hook"):
            async def _handle_telegram_chat(chat_msg: TelegramChatMessage) -> str:
                bot_lang = self.settings.AIOPS_BOT_LANGUAGE
                try:
                    if chat_msg.command == "/predict":
                        resp = await self.assistant.chat(
                            chat_msg.query
                            or ("dự báo tài nguyên 24h" if bot_lang == "vi" else "24h resource forecast"),
                            language=bot_lang,
                        )
                        return resp.answer
                    if chat_msg.command == "/runbooks":
                        if not chat_msg.query:
                            catalog = self.rag_pipeline.list_runbooks()
                            if bot_lang == "en":
                                lines = [f"📘 InfraPulse SRE Runbook Catalog ({len(catalog)} entries):"]
                                for item in catalog[:10]:
                                    lines.append(
                                        f"• {item['title']} [{item['domain']}/{item['os_type']}] — "
                                        f"action: {item['action_id'] or 'manual-review'}"
                                    )
                                lines.append("\nUse `/runbooks <keyword>` to view Prechecks / Postchecks / Rollback.")
                            else:
                                lines = [f"📘 InfraPulse SRE Runbook Catalog ({len(catalog)} mục):"]
                                for item in catalog[:10]:
                                    lines.append(
                                        f"• {item['title']} [{item['domain']}/{item['os_type']}] — "
                                        f"action: {item['action_id'] or 'manual-review'}"
                                    )
                                lines.append("\nDùng `/runbooks <từ khóa>` để xem chi tiết Prechecks / Postchecks / Rollback.")
                            return "\n".join(lines)
                        resp = await self.assistant.chat(f"runbook {chat_msg.query}", language=bot_lang)
                        return resp.answer
                    resp = await self.assistant.chat(
                        chat_msg.query or chat_msg.text,
                        language=bot_lang,
                    )
                    return resp.answer
                except GuardrailViolationError as exc:
                    if bot_lang == "en":
                        return f"🛡️ Request rejected by security guardrails: {exc}"
                    return f"🛡️ Yêu cầu bị từ chối bởi chính sách bảo mật: {exc}"

            self.telegram_service.set_chat_hook(_handle_telegram_chat)

    def get_runtime_settings(self) -> dict[str, Any]:
        """Return sanitized Tab 1 + Tab 2 runtime settings and non-secret readiness flags."""
        return {
            "telegram_admin_chat_id": (self.settings.TELEGRAM_ADMIN_CHAT_ID or "").strip(),
            "bot_language": self.settings.AIOPS_BOT_LANGUAGE,
            "telegram_notifications_enabled": bool(self.settings.TELEGRAM_NOTIFICATIONS_ENABLED),
            "telegram_approval_ttl_seconds": int(self.settings.TELEGRAM_APPROVAL_TTL_SECONDS),
            "default_provider": self.settings.AIOPS_DEFAULT_PROVIDER,
            "enable_provider_fallback": bool(self.settings.AIOPS_ENABLE_PROVIDER_FALLBACK),
            "deepseek_model": self.settings.DEEPSEEK_MODEL,
            "deepseek_reasoning_model": self.settings.DEEPSEEK_REASONING_MODEL,
            "gemini_model": self.settings.GEMINI_MODEL,
            "dedup_cooldown_seconds": int(self.settings.AIOPS_DEDUP_COOLDOWN_SECONDS),
            "cache_ttl_seconds": int(self.settings.AIOPS_CACHE_TTL_SECONDS),
            "bot_token_configured": bool(self.settings.TELEGRAM_BOT_TOKEN.get_secret_value().strip()),
            "deepseek_key_configured": bool(self.settings.DEEPSEEK_API_KEY.get_secret_value().strip()),
            "gemini_key_configured": bool(self.settings.GEMINI_API_KEY.get_secret_value().strip()),
            "telegram_polling_active": bool(self.telegram_service.is_polling_active),
            "ssm_telegram_chat_id_param": (self.settings.AIOPS_TELEGRAM_CHAT_ID_PARAM or "").strip(),
            "ssm_runtime_settings_param": (self.settings.AIOPS_RUNTIME_SETTINGS_PARAM or "").strip(),
        }

    def apply_runtime_settings(self, updates: dict[str, Any]) -> dict[str, Any]:
        """Validate and hot-reload Tab 1 + Tab 2 operational settings in memory without restarting."""
        if not updates:
            return self.get_runtime_settings()

        key_map: dict[str, str] = {
            "telegram_admin_chat_id": "TELEGRAM_ADMIN_CHAT_ID",
            "telegramAdminChatId": "TELEGRAM_ADMIN_CHAT_ID",
            "bot_language": "AIOPS_BOT_LANGUAGE",
            "botLanguage": "AIOPS_BOT_LANGUAGE",
            "telegram_notifications_enabled": "TELEGRAM_NOTIFICATIONS_ENABLED",
            "telegramNotificationsEnabled": "TELEGRAM_NOTIFICATIONS_ENABLED",
            "telegram_approval_ttl_seconds": "TELEGRAM_APPROVAL_TTL_SECONDS",
            "telegramApprovalTtlSeconds": "TELEGRAM_APPROVAL_TTL_SECONDS",
            "default_provider": "AIOPS_DEFAULT_PROVIDER",
            "defaultProvider": "AIOPS_DEFAULT_PROVIDER",
            "enable_provider_fallback": "AIOPS_ENABLE_PROVIDER_FALLBACK",
            "enableProviderFallback": "AIOPS_ENABLE_PROVIDER_FALLBACK",
            "deepseek_model": "DEEPSEEK_MODEL",
            "deepseekModel": "DEEPSEEK_MODEL",
            "deepseek_reasoning_model": "DEEPSEEK_REASONING_MODEL",
            "deepseekReasoningModel": "DEEPSEEK_REASONING_MODEL",
            "gemini_model": "GEMINI_MODEL",
            "geminiModel": "GEMINI_MODEL",
            "dedup_cooldown_seconds": "AIOPS_DEDUP_COOLDOWN_SECONDS",
            "dedupCooldownSeconds": "AIOPS_DEDUP_COOLDOWN_SECONDS",
            "cache_ttl_seconds": "AIOPS_CACHE_TTL_SECONDS",
            "cacheTtlSeconds": "AIOPS_CACHE_TTL_SECONDS",
        }

        patch: dict[str, Any] = {}
        for raw_key, raw_val in updates.items():
            target = key_map.get(raw_key)
            if target is None or raw_val is None:
                continue
            if target == "TELEGRAM_ADMIN_CHAT_ID":
                chat_str = str(raw_val).strip()
                if chat_str:
                    parts = [p.strip() for p in chat_str.split(",") if p.strip()]
                    if not parts or len(parts) > 5 or any(not p.lstrip("-").isdigit() for p in parts):
                        raise ValueError("telegram_admin_chat_id must be 1-5 comma-separated numeric Telegram IDs.")
                    patch[target] = ",".join(parts)
                else:
                    patch[target] = ""
            elif target == "AIOPS_BOT_LANGUAGE":
                lang = str(raw_val).strip().lower()
                if lang not in {"vi", "en"}:
                    raise ValueError("bot_language must be 'vi' or 'en'.")
                patch[target] = lang
            elif target == "AIOPS_DEFAULT_PROVIDER":
                prov = str(raw_val).strip().lower()
                if prov not in {"deepseek", "gemini"}:
                    raise ValueError("default_provider must be 'deepseek' or 'gemini'.")
                patch[target] = prov
            elif target in {"TELEGRAM_NOTIFICATIONS_ENABLED", "AIOPS_ENABLE_PROVIDER_FALLBACK"}:
                if not isinstance(raw_val, bool):
                    raise ValueError(f"{raw_key} must be a boolean.")
                patch[target] = raw_val
            elif target == "TELEGRAM_APPROVAL_TTL_SECONDS":
                val = int(raw_val)
                if val < 60 or val > 604800:
                    raise ValueError("telegram_approval_ttl_seconds must be between 60 and 604800.")
                patch[target] = val
            elif target in {"AIOPS_DEDUP_COOLDOWN_SECONDS", "AIOPS_CACHE_TTL_SECONDS"}:
                val = int(raw_val)
                if val < 0 or val > 86400:
                    raise ValueError(f"{raw_key} must be between 0 and 86400.")
                patch[target] = val
            elif target in {"DEEPSEEK_MODEL", "DEEPSEEK_REASONING_MODEL", "GEMINI_MODEL"}:
                model_str = str(raw_val).strip()
                if not model_str or len(model_str) > 64:
                    raise ValueError(f"{raw_key} must be a non-empty model name (<= 64 chars).")
                patch[target] = model_str

        if not patch:
            return self.get_runtime_settings()

        # Sync lightweight DeepSeek model with primary deepseek model when updated
        if "DEEPSEEK_MODEL" in patch:
            patch["DEEPSEEK_LIGHTWEIGHT_MODEL"] = patch["DEEPSEEK_MODEL"]

        self.settings = self.settings.model_copy(update=patch)
        self.telegram_service.settings = self.settings
        self.telegram_service.approval_ttl_seconds = max(60, int(self.settings.TELEGRAM_APPROVAL_TTL_SECONDS))
        self.deduplicator.cooldown_seconds = max(0, int(self.settings.AIOPS_DEDUP_COOLDOWN_SECONDS))
        self.response_cache.ttl_seconds = max(0, int(self.settings.AIOPS_CACHE_TTL_SECONDS))

        provider_keys = {
            "AIOPS_DEFAULT_PROVIDER",
            "AIOPS_ENABLE_PROVIDER_FALLBACK",
            "DEEPSEEK_MODEL",
            "DEEPSEEK_LIGHTWEIGHT_MODEL",
            "DEEPSEEK_REASONING_MODEL",
            "GEMINI_MODEL",
        }
        if self._uses_default_provider and (provider_keys & set(patch.keys())):
            self.llm_provider = self._create_default_provider()
            self.assistant.llm_provider = self.llm_provider
        self.assistant.settings = self.settings
        return self.get_runtime_settings()

    def _create_default_provider(self) -> BaseLLMProvider:
        try:
            from app.providers.router import ProviderRouter

            return ProviderRouter(self.settings)
        except ImportError:
            if self.settings.AIOPS_DEFAULT_PROVIDER == "gemini":
                return GeminiProvider(self.settings)
            return DeepSeekProvider(self.settings)

    def _create_default_mcp_tools(self) -> MCPToolRegistry:
        init_params = inspect.signature(MCPToolRegistry.__init__).parameters
        if "settings" in init_params:
            return MCPToolRegistry(settings=self.settings, rag_pipeline=self.rag_pipeline)  # type: ignore[call-arg]
        return MCPToolRegistry(rag_pipeline=self.rag_pipeline)

    async def _invoke_llm(
        self,
        request: InferenceRequest,
        *,
        model_tier: str | None = None,
    ) -> InferenceResponse:
        gen_params = inspect.signature(self.llm_provider.generate).parameters
        if model_tier and "model_tier" in gen_params:
            return await self.llm_provider.generate(request, model_tier=model_tier)  # type: ignore[call-arg]
        return await self.llm_provider.generate(request)

    def _remember_policy(self, fingerprint: str, policy: PolicyDecision) -> None:
        max_entries = max(1, self.settings.AIOPS_MAX_CACHE_ENTRIES)
        if len(self._last_policy_by_fingerprint) >= max_entries and fingerprint not in self._last_policy_by_fingerprint:
            oldest_key = next(iter(self._last_policy_by_fingerprint))
            self._last_policy_by_fingerprint.pop(oldest_key, None)
        self._last_policy_by_fingerprint[fingerprint] = policy

    @staticmethod
    def _extract_ssl_target_id(alert: AlertItem, ssl_ctx_res: MCPToolCallResult | None) -> str | None:
        """Resolve management-backend SSL target UUID/ID from MCP context or alert labels."""
        if ssl_ctx_res is not None and isinstance(ssl_ctx_res.data, dict):
            data = ssl_ctx_res.data
            for direct_key in ("target_id", "id"):
                val = data.get(direct_key)
                if isinstance(val, str) and val.strip():
                    return val.strip()
            for nested_key in ("target", "matched_target", "ssl_target"):
                nested = data.get(nested_key)
                if isinstance(nested, dict):
                    val = nested.get("id") or nested.get("target_id")
                    if isinstance(val, str) and val.strip():
                        return val.strip()
            for list_key in ("matches", "targets"):
                items = data.get(list_key)
                if isinstance(items, list) and items and isinstance(items[0], dict):
                    val = items[0].get("id") or items[0].get("target_id")
                    if isinstance(val, str) and val.strip():
                        return val.strip()
        label_id = (alert.labels.get("ssl_target_id") or "").strip()
        return label_id or None

    @staticmethod
    def _extract_json_object(raw_text: str) -> dict[str, object]:
        """Extract JSON object from raw LLM text (handles optional `<think>` or markdown fences)."""
        cleaned = raw_text.strip()
        if "</think>" in cleaned:
            cleaned = cleaned.split("</think>", maxsplit=1)[1].strip()
        if cleaned.startswith("```"):
            lines = [line for line in cleaned.splitlines() if not line.strip().startswith("```")]
            cleaned = "\n".join(lines).strip()
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start != -1 and end != -1 and end > start:
            cleaned = cleaned[start : end + 1]
        parsed = json.loads(cleaned)
        if not isinstance(parsed, dict):
            raise ValueError("Expected top-level JSON object.")
        return parsed

    def _build_fallback_rca(
        self,
        alert: AlertItem,
        policy: PolicyDecision,
        *,
        fallback_note: str | None = None,
        executed_tools: list[str] | None = None,
    ) -> RCAReport:
        """Construct a deterministic structured RCA report if LLM inference is offline or skipped."""
        evidence = [
            f"domain={alert.domain}",
            f"target_id={alert.target_id}",
            f"server_id={alert.server_id}",
            f"alertname={alert.alert_name}",
            f"declared_severity={alert.declared_severity}",
        ]
        if fallback_note:
            evidence.append(f"note={fallback_note}")

        return RCAReport(
            agent_name=self.settings.AIOPS_AGENT_NAME,
            provider_name=self.llm_provider.provider_name,
            model_name=self.llm_provider.model_name,
            summary=(
                f"[{policy.severity.value.upper()}] Incident '{alert.alert_name}' detected on "
                f"target '{alert.target_id}'."
            ),
            evidence=evidence,
            possible_causes=[
                alert.annotations.get("description")
                or alert.annotations.get("summary")
                or f"Threshold breach on {alert.alert_name}"
            ],
            recommended_action_id=(
                policy.approved_action_id
                if policy.allow_automated_execution
                else policy.jev_decision.candidate_action_id
            ),
            risk_level=policy.severity,
            confidence=policy.jev_decision.confidence,
            requires_approval=policy.requires_human_approval,
            understanding=(
                f"{self.settings.AIOPS_AGENT_NAME} identified a {policy.severity.value}-severity "
                f"{alert.domain} event ('{alert.alert_name}') on '{alert.target_id}'."
            ),
            proposed_resolution=(
                "Verify live telemetry in Amazon Managed Prometheus / Grafana and execute the allowlisted "
                "runbook step only after verifying preconditions."
            ),
            expected_impact=(
                "Minimal impact if read-only diagnostics run first; service or container restart actions "
                "may cause brief connection draining."
            ),
            intended_tools=executed_tools or ["query_domain_metrics", "get_server_context", "search_runbook"],
        )

    @staticmethod
    def _format_notification(
        alert: AlertItem,
        policy: PolicyDecision,
        rca: RCAReport | None,
    ) -> str:
        """Format the operator/Telegram announcement according to severity tier."""
        target = alert.target_id
        if policy.strategy == ExecutionStrategy.NO_ACTION_RESOLVED:
            return f"[RESOLVED] Alert '{alert.alert_name}' on '{target}' has cleared."

        if policy.severity == SeverityTier.CRITICAL:
            summary = rca.summary if rca else "Read-only RCA pending."
            return (
                f"🚨 [CRITICAL ESCALATION - NO AUTO EXECUTION] Target={target} "
                f"Alert={alert.alert_name} | {summary}"
            )

        if policy.strategy == ExecutionStrategy.REQUEST_HITL_APPROVAL:
            action = (rca.recommended_action_id if rca else None) or "manual-review"
            return (
                f"⚠️ [HITL APPROVAL REQUIRED] Target={target} Alert={alert.alert_name} "
                f"ProposedAction={action} | Please Approve or Reject."
            )

        return (
            f"✅ [LOW - AUTO ALLOWLISTED] Target={target} Alert={alert.alert_name} "
            f"Action={policy.approved_action_id}"
        )

    async def _run_stage6_diagnostics(
        self,
        alert: AlertItem,
        policy: PolicyDecision,
        *,
        correlation_group: CorrelationGroup | None = None,
    ) -> tuple[list[str], list[str], str, list[Any], dict[str, Any] | None]:
        """Execute domain-aware MCP diagnostics, RAG runbook lookup, and safe allowlisted actions."""
        mcp_tool_summaries: list[str] = []
        executed_tools: list[str] = []

        if correlation_group is not None:
            mcp_tool_summaries.append(
                f"Smart Alert Correlation ({correlation_group.group_id}): {correlation_group.causal_chain} "
                f"(suppressed={correlation_group.suppressed_count}, "
                f"combined_severity={correlation_group.combined_severity.value})."
            )

        # 1. Domain metrics bundle (AMP SigV4 / parameterized PromQL)
        if hasattr(self.mcp_tools, "query_domain_metrics"):
            metric_results = await self.mcp_tools.query_domain_metrics(
                domain=alert.domain,
                target_id=alert.target_id,
                platform=alert.platform,
                container=alert.labels.get("container"),
                filepath=alert.labels.get("filepath"),
                window_minutes=15,
            )
            if isinstance(metric_results, list):
                for item in metric_results:
                    if item.formatted_context:
                        mcp_tool_summaries.append(item.formatted_context)
            elif metric_results is not None and metric_results.formatted_context:
                mcp_tool_summaries.append(metric_results.formatted_context)
            executed_tools.append("query_domain_metrics")
        else:
            alert_lower = alert.alert_name.lower()
            target_metric = (
                "mem_used_percent"
                if "mem" in alert_lower
                else "disk_used_percent"
                if "disk" in alert_lower or "tmp" in alert_lower
                else "cpu_usage_active"
                if "cpu" in alert_lower
                else "up"
            )
            prom_res = await self.mcp_tools.query_prometheus(
                metric=target_metric,
                server_id=alert.server_id,
                window_minutes=15,
            )
            if prom_res.formatted_context:
                mcp_tool_summaries.append(prom_res.formatted_context)
            executed_tools.append("query_prometheus")

        # 2. Target context (SSL target context and/or server context)
        ssl_ctx_res: MCPToolCallResult | None = None
        if alert.domain == "ssl" and hasattr(self.mcp_tools, "get_ssl_target_context"):
            ssl_ctx_res = await self.mcp_tools.get_ssl_target_context(
                endpoint=alert.labels.get("endpoint"),
                target_name=alert.labels.get("target_name") or alert.labels.get("subject_CN"),
                server_id=None if alert.is_external_ssl else alert.server_id,
                filepath=alert.labels.get("filepath"),
            )
            if ssl_ctx_res.formatted_context:
                mcp_tool_summaries.append(ssl_ctx_res.formatted_context)
            executed_tools.append("get_ssl_target_context")
            if not alert.is_external_ssl and alert.server_id != "unknown-server":
                ctx_res = await self.mcp_tools.get_server_context(
                    server_id=alert.server_id,
                    labels=alert.labels,
                )
                if ctx_res.formatted_context:
                    mcp_tool_summaries.append(ctx_res.formatted_context)
                executed_tools.append("get_server_context")
        else:
            ctx_res = await self.mcp_tools.get_server_context(
                server_id=alert.server_id,
                labels=alert.labels,
            )
            if ctx_res.formatted_context:
                mcp_tool_summaries.append(ctx_res.formatted_context)
            executed_tools.append("get_server_context")

        # 2b. Centralized Loki Logs context for VM & Container incidents when Loki is configured
        loki_client = getattr(self.mcp_tools, "loki_client", None)
        if (
            alert.domain in {"container", "vm"}
            and alert.server_id
            and alert.server_id != "unknown-server"
            and loki_client is not None
            and getattr(loki_client, "is_configured", False)
            and hasattr(self.mcp_tools, "query_loki_logs")
        ):
            log_source = (
                "docker"
                if alert.domain == "container"
                else ("windows" if (alert.platform or "").lower() == "windows" else "systemd")
            )
            loki_res = await self.mcp_tools.query_loki_logs(
                server_id=alert.server_id,
                source=log_source,
                container=alert.labels.get("container"),
                window_minutes=15,
                limit=30,
            )
            executed_tools.append("query_loki_logs")
            if loki_res.formatted_context:
                mcp_tool_summaries.append(loki_res.formatted_context)

        # 3. Multi-stage RAG runbook search
        rag_terms: list[str] = [
            alert.alert_name,
            alert.domain,
            alert.labels.get("container", ""),
            alert.labels.get("endpoint", ""),
            alert.annotations.get("summary", ""),
            alert.annotations.get("description", ""),
        ]
        if correlation_group is not None:
            rag_terms.append("SmartAlertCascade")
            rag_terms.append(correlation_group.causal_chain)
            rag_terms.extend(sym.alert_name for sym in correlation_group.symptoms)

        rag_query = " ".join(filter(None, rag_terms))
        rag_kwargs: dict[str, Any] = {
            "query": rag_query,
            "os_type": alert.labels.get("os") or alert.platform,
            "service": alert.labels.get("service") or alert.labels.get("container"),
            "top_k": 3 if correlation_group is not None else 2,
        }
        if "domain" in inspect.signature(self.mcp_tools.search_runbook).parameters:
            rag_kwargs["domain"] = alert.domain
        rag_res = await self.mcp_tools.search_runbook(**rag_kwargs)
        executed_tools.append("search_runbook")
        matched_chunks = rag_res.data.get("matched_chunks") or []

        # 4. Safe allowlisted automated action execution (`reprobe-ssl-target`)
        executed_action_result: dict[str, Any] | None = None
        if (
            policy.allow_automated_execution
            and policy.approved_action_id == "reprobe-ssl-target"
            and hasattr(self.mcp_tools, "reprobe_ssl_target")
        ):
            resolved_ssl_target_id = self._extract_ssl_target_id(alert, ssl_ctx_res)
            if resolved_ssl_target_id:
                reprobe_res = await self.mcp_tools.reprobe_ssl_target(target_id=resolved_ssl_target_id)
                executed_tools.append("reprobe_ssl_target")
                if reprobe_res.formatted_context:
                    mcp_tool_summaries.append(reprobe_res.formatted_context)
                executed_action_result = {
                    "action_id": "reprobe-ssl-target",
                    "target_id": resolved_ssl_target_id,
                    **reprobe_res.model_dump(),
                }

        return (
            mcp_tool_summaries,
            executed_tools,
            rag_res.formatted_context,
            matched_chunks,
            executed_action_result,
        )

    async def _process_single_alert(
        self,
        alert: AlertItem,
        *,
        payload: AlertWebhookPayload,
        correlation_id: str,
        correlation_group: CorrelationGroup | None = None,
    ) -> WebhookProcessingResult:
        """Run the full traceable pipeline for a single alert inside a webhook batch."""
        started = time.perf_counter()
        fingerprint = alert.compute_fingerprint()
        corr_group_dict = (
            correlation_group.model_dump(mode="json")
            if correlation_group is not None
            else None
        )

        # Handle resolved alerts immediately and clear deduplication cooldown, correlator, & cached policy
        if payload.status == AlertStatus.RESOLVED or alert.status == AlertStatus.RESOLVED:
            self.deduplicator.clear(fingerprint)
            self.correlator.clear_fingerprint(fingerprint)
            self._last_policy_by_fingerprint.pop(fingerprint, None)
            jev_req = JevDecisionRequest(
                fingerprint=fingerprint,
                server_id=alert.server_id,
                alert_name=alert.alert_name,
                declared_severity=alert.declared_severity,
                status=AlertStatus.RESOLVED.value,
                domain=alert.domain,
                target_id=alert.target_id,
                labels=alert.labels,
                annotations=alert.annotations,
            )
            jev_resp = self.jev_client.evaluate_heuristic(jev_req)
            policy = self.policy_gate.enforce(jev_resp, alert_status=AlertStatus.RESOLVED)
            tg_resolved_receipt: dict[str, Any] | None = None
            if hasattr(self.telegram_service, "notify_resolved"):
                tg_res = await self.telegram_service.notify_resolved(
                    alert,
                    fingerprint=fingerprint,
                )
                tg_resolved_receipt = tg_res.model_dump()
            await self.management_client.resolve_by_fingerprint(fingerprint)
            latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
            trace = PipelineTraceMetadata(
                correlation_id=correlation_id,
                fingerprint=fingerprint,
                jev_backend=jev_resp.backend_mode,
                latency_ms=latency_ms,
            )
            return WebhookProcessingResult(
                incident_fingerprint=fingerprint,
                server_id=alert.server_id,
                alert_name=alert.alert_name,
                strategy=policy.strategy,
                policy_decision=policy,
                notification_message=self._format_notification(alert, policy, None),
                telegram_receipt=tg_resolved_receipt,
                trace=trace,
            )

        # Stage 3: Alert Storm Fingerprint Deduplication (Tier 0 Cost Shield)
        if self.deduplicator.is_duplicate(fingerprint):
            cached_rca = self.response_cache.get(fingerprint)
            cached_policy = self._last_policy_by_fingerprint.get(fingerprint)
            resolved_strategy = (
                cached_policy.strategy
                if cached_policy is not None
                else ExecutionStrategy.REQUEST_HITL_APPROVAL
            )
            latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
            trace = PipelineTraceMetadata(
                correlation_id=correlation_id,
                fingerprint=fingerprint,
                deduplicated=True,
                cache_hit=cached_rca is not None,
                jev_backend=(
                    cached_policy.jev_decision.backend_mode
                    if cached_policy is not None
                    else "heuristic"
                ),
                llm_provider=cached_rca.provider_name if cached_rca is not None else "none",
                llm_model=cached_rca.model_name if cached_rca is not None else "none",
                latency_ms=latency_ms,
            )
            return WebhookProcessingResult(
                incident_fingerprint=fingerprint,
                server_id=alert.server_id,
                alert_name=alert.alert_name,
                strategy=resolved_strategy,
                deduplicated=True,
                cache_hit=cached_rca is not None,
                policy_decision=cached_policy,
                rca_report=cached_rca,
                notification_message=(
                    f"[SUPPRESSED DUPLICATE] Alert '{alert.alert_name}' on "
                    f"'{alert.target_id}' is within active cooldown window."
                ),
                trace=trace,
            )

        # Stage 4: Jev Decision Model + Deterministic Policy Gate
        effective_declared_severity = alert.declared_severity
        base_summary = alert.annotations.get("summary") or payload.message or payload.title
        if correlation_group is not None:
            if correlation_group.combined_severity == SeverityTier.CRITICAL:
                effective_declared_severity = "critical"
            base_summary = (
                f"{base_summary} | Smart Correlation: {correlation_group.causal_chain}"
                if base_summary
                else correlation_group.causal_chain
            )

        jev_request = JevDecisionRequest(
            fingerprint=fingerprint,
            server_id=alert.server_id,
            alert_name=alert.alert_name,
            declared_severity=effective_declared_severity,
            status=alert.status.value,
            domain=alert.domain,
            target_id=alert.target_id,
            summary=base_summary,
            labels=alert.labels,
            annotations=alert.annotations,
        )
        jev_response = await self.jev_client.evaluate(jev_request)
        if (
            correlation_group is not None
            and correlation_group.combined_severity == SeverityTier.CRITICAL
            and jev_response.severity != SeverityTier.CRITICAL
        ):
            jev_response = jev_response.model_copy(
                update={
                    "severity": SeverityTier.CRITICAL,
                    "recommended_model_tier": "reasoning",
                    "rationale": (
                        f"{jev_response.rationale} Escalated to CRITICAL due to correlated cascade: "
                        f"{correlation_group.causal_chain}"
                    ),
                }
            )
        policy = self.policy_gate.enforce(jev_response, alert_status=alert.status)
        self._remember_policy(fingerprint, policy)

        # Stage 5: Cache Lookup (Tier 1 Cost Shield)
        cached = self.response_cache.get(fingerprint)
        if cached is not None:
            self.deduplicator.record(fingerprint)
            tg_notify_kwargs: dict[str, Any] = {"fingerprint": fingerprint}
            if "correlation_group" in inspect.signature(self.telegram_service.notify_and_request_approval).parameters:
                tg_notify_kwargs["correlation_group"] = corr_group_dict
            tg_receipt = await self.telegram_service.notify_and_request_approval(
                alert, policy, cached, **tg_notify_kwargs
            )
            tg_receipt_dict = tg_receipt.model_dump()
            await self.management_client.record_incident(
                alert=alert,
                policy=policy,
                rca=cached,
                fingerprint=fingerprint,
                correlation_id=correlation_id,
                mcp_tools=cached.intended_tools,
                telegram_receipt=tg_receipt_dict,
            )
            latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
            trace = PipelineTraceMetadata(
                correlation_id=correlation_id,
                fingerprint=fingerprint,
                cache_hit=True,
                jev_backend=jev_response.backend_mode,
                llm_provider=cached.provider_name,
                llm_model=cached.model_name,
                latency_ms=latency_ms,
            )
            return WebhookProcessingResult(
                incident_fingerprint=fingerprint,
                server_id=alert.server_id,
                alert_name=alert.alert_name,
                strategy=policy.strategy,
                cache_hit=True,
                policy_decision=policy,
                rca_report=cached,
                notification_message=self._format_notification(alert, policy, cached),
                telegram_receipt=tg_receipt_dict,
                correlation_group=corr_group_dict,
                trace=trace,
            )

        # Stage 6: Execute Domain-Aware Read-Only MCP Tools, RAG Runbooks, & Allowlisted SSL Reprobe
        (
            mcp_tool_summaries,
            executed_tools,
            grounded_runbook_context,
            matched_chunks,
            executed_action_result,
        ) = await self._run_stage6_diagnostics(
            alert,
            policy,
            correlation_group=correlation_group,
        )

        # Stage 7: LLM Inference (with model_tier routing) + Output Schema Validation
        prompt_tokens = 0
        completion_tokens = 0
        system_prompt = build_system_prompt(
            self.settings.AIOPS_AGENT_NAME,
            bot_language=self.settings.AIOPS_BOT_LANGUAGE,
        )
        user_prompt = build_rca_user_prompt(
            alert,
            policy,
            grounded_runbook_context=grounded_runbook_context,
            mcp_tool_summaries=mcp_tool_summaries,
            correlation_group=corr_group_dict,
        )

        try:
            inference_resp = await self._invoke_llm(
                InferenceRequest(
                    system_prompt=system_prompt,
                    user_prompt=user_prompt,
                    temperature=0.1,
                    response_json=True,
                ),
                model_tier=policy.routing_model_tier,
            )
            prompt_tokens = inference_resp.prompt_tokens
            completion_tokens = inference_resp.completion_tokens
            parsed_json = self._extract_json_object(inference_resp.content)
            rca_report = RCAReport(
                agent_name=self.settings.AIOPS_AGENT_NAME,
                provider_name=inference_resp.provider_name,
                model_name=inference_resp.model_name,
                summary=str(parsed_json.get("summary") or f"RCA for {alert.alert_name}"),
                evidence=[str(x) for x in (parsed_json.get("evidence") or [])],  # type: ignore[union-attr]
                possible_causes=[str(x) for x in (parsed_json.get("possible_causes") or [])],  # type: ignore[union-attr]
                recommended_action_id=(
                    str(parsed_json["recommended_action_id"])
                    if parsed_json.get("recommended_action_id")
                    else policy.approved_action_id
                ),
                risk_level=policy.severity,
                confidence=float(parsed_json.get("confidence", policy.jev_decision.confidence)),  # type: ignore[arg-type]
                requires_approval=policy.requires_human_approval,
                understanding=str(parsed_json.get("understanding") or ""),
                proposed_resolution=str(parsed_json.get("proposed_resolution") or ""),
                expected_impact=str(parsed_json.get("expected_impact") or ""),
                intended_tools=[
                    str(x)
                    for x in (
                        parsed_json.get("intended_tools")  # type: ignore[union-attr]
                        or executed_tools
                    )
                ],
            )
        except (ProviderError, ValueError, KeyError, TypeError):
            rca_report = self._build_fallback_rca(
                alert,
                policy,
                fallback_note="Generated via deterministic fallback while LLM provider was unavailable.",
                executed_tools=executed_tools,
            )

        self.deduplicator.record(fingerprint)
        self.response_cache.set(fingerprint, rca_report)

        # Stage 8: Telegram Notification & HITL Approval Dispatch + DB Persistence
        tg_kwargs: dict[str, Any] = {"fingerprint": fingerprint}
        if "correlation_group" in inspect.signature(self.telegram_service.notify_and_request_approval).parameters:
            tg_kwargs["correlation_group"] = corr_group_dict
        tg_receipt = await self.telegram_service.notify_and_request_approval(
            alert,
            policy,
            rca_report,
            **tg_kwargs,
        )
        tg_receipt_dict = tg_receipt.model_dump()
        await self.management_client.record_incident(
            alert=alert,
            policy=policy,
            rca=rca_report,
            fingerprint=fingerprint,
            correlation_id=correlation_id,
            mcp_tools=executed_tools,
            telegram_receipt=tg_receipt_dict,
        )

        latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
        trace = PipelineTraceMetadata(
            correlation_id=correlation_id,
            fingerprint=fingerprint,
            jev_backend=jev_response.backend_mode,
            rag_chunks_retrieved=len(matched_chunks),
            mcp_tools_executed=executed_tools,
            llm_provider=rca_report.provider_name,
            llm_model=rca_report.model_name,
            latency_ms=latency_ms,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
        )
        return WebhookProcessingResult(
            incident_fingerprint=fingerprint,
            server_id=alert.server_id,
            alert_name=alert.alert_name,
            strategy=policy.strategy,
            policy_decision=policy,
            rca_report=rca_report,
            notification_message=self._format_notification(alert, policy, rca_report),
            telegram_receipt=tg_receipt_dict,
            executed_action_result=executed_action_result,
            correlation_group=corr_group_dict,
            trace=trace,
        )

    async def process_webhook(
        self,
        payload: AlertWebhookPayload,
        *,
        correlation_id: str | None = None,
    ) -> WebhookProcessingResult:
        """Execute the full Step 8 traceable pipeline with Smart Alert Correlation."""
        corr_id = correlation_id or f"req-{uuid.uuid4().hex[:12]}"

        # Stage 1 & 2: Input validation & Prompt-Injection Guardrails across the entire batch
        InputSanitizer.validate_webhook_payload(payload)

        # Propagate top-level RESOLVED status so correlator clears resolved fingerprints cleanly
        effective_alerts = [
            alert.model_copy(update={"status": AlertStatus.RESOLVED})
            if payload.status == AlertStatus.RESOLVED and alert.status != AlertStatus.RESOLVED
            else alert
            for alert in payload.alerts
        ]

        # Smart Alert Correlation: collapse same-host cascading symptoms into 1 unified root-cause RCA
        primary_alerts, groups_by_root_fp = self.correlator.correlate_batch(effective_alerts)

        if not primary_alerts:
            # All incoming alerts were downstream symptoms absorbed into an already-active root group
            first_alert = effective_alerts[0]
            active_group = next(iter(groups_by_root_fp.values()), None)
            group_dict = active_group.model_dump(mode="json") if active_group is not None else None
            root_fp = active_group.root_fingerprint if active_group is not None else first_alert.compute_fingerprint()
            cached_policy = self._last_policy_by_fingerprint.get(root_fp)
            cached_rca = self.response_cache.get(root_fp)
            resolved_strategy = (
                cached_policy.strategy
                if cached_policy is not None
                else ExecutionStrategy.ESCALATE_NOTIFY_ONLY
                if (active_group and active_group.combined_severity == SeverityTier.CRITICAL)
                else ExecutionStrategy.REQUEST_HITL_APPROVAL
            )
            trace = PipelineTraceMetadata(
                correlation_id=corr_id,
                fingerprint=first_alert.compute_fingerprint(),
                deduplicated=True,
                cache_hit=cached_rca is not None,
                llm_provider=cached_rca.provider_name if cached_rca is not None else "none",
                llm_model=cached_rca.model_name if cached_rca is not None else "none",
            )
            chain_msg = (
                active_group.causal_chain
                if active_group is not None
                else f"Absorbed correlated symptom '{first_alert.alert_name}'"
            )
            return WebhookProcessingResult(
                incident_fingerprint=first_alert.compute_fingerprint(),
                server_id=first_alert.server_id,
                alert_name=first_alert.alert_name,
                strategy=resolved_strategy,
                deduplicated=True,
                cache_hit=cached_rca is not None,
                policy_decision=cached_policy,
                rca_report=cached_rca,
                correlation_group=group_dict,
                notification_message=f"[CORRELATED SYMPTOM SUPPRESSED] {chain_msg}",
                alerts_processed=0,
                batch_results=[],
                trace=trace,
            )

        results: list[WebhookProcessingResult] = []
        total = len(primary_alerts)
        for idx, alert in enumerate(primary_alerts):
            alert_corr_id = corr_id if total == 1 else f"{corr_id}-{idx + 1}"
            group = groups_by_root_fp.get(alert.compute_fingerprint())
            result = await self._process_single_alert(
                alert,
                payload=payload,
                correlation_id=alert_corr_id,
                correlation_group=group,
            )
            results.append(result)

        primary_result = results[0]
        return primary_result.model_copy(
            update={
                "alerts_processed": total,
                "batch_results": results,
            }
        )
