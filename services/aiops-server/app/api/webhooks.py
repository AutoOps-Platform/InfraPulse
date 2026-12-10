"""Webhook ingestion, Jev evaluation, MCP tool invocation, RAG search, and Telegram HITL routes."""

from __future__ import annotations

import hmac
import inspect
from typing import Any

from fastapi import APIRouter, Header, HTTPException, Request, status
from pydantic import BaseModel, Field

from app.agent.prompts import build_system_prompt
from app.approvals.telegram import ApprovalRecord, TelegramChatReply
from app.chat.assistant import AssistantChatRequest, AssistantChatResponse
from app.guardrails.sanitizer import GuardrailViolationError, InputSanitizer
from app.predictive.monitor import (
    PredictiveScanReport,
    PredictiveWarning,
    TimeSeriesPoint,
)
from app.providers.base import InferenceRequest, InferenceResponse, ProviderError
from app.rag.runbook_rag import RunbookRetrievalResult
from app.schemas.alert import AlertWebhookPayload
from app.schemas.decision import JevDecisionRequest, PolicyDecision
from app.schemas.rca import WebhookProcessingResult
from app.tools.mcp_tools import MCPToolCallResult, MCPToolDefinition

router = APIRouter(prefix="/api/v1", tags=["aiops"])


class DirectInferencePayload(BaseModel):
    """Request body for testing direct LLM connectivity via `/api/v1/agent/infer`."""

    prompt: str = Field(min_length=1, max_length=4096)
    system_prompt: str | None = None
    temperature: float = Field(default=0.1, ge=0.0, le=2.0)
    max_tokens: int = Field(default=512, ge=1, le=4096)
    response_json: bool = False


class MCPToolInvokePayload(BaseModel):
    """Request body for invoking a read-only MCP diagnostic tool."""

    tool_name: str
    arguments: dict[str, Any] = Field(default_factory=dict)


class RAGSearchPayload(BaseModel):
    """Request body for querying the Runbook RAG pipeline."""

    query: str = Field(min_length=1, max_length=1024)
    os_type: str | None = None
    service: str | None = None
    domain: str | None = None
    top_k: int = Field(default=2, ge=1, le=5)


class PredictiveScanPayload(BaseModel):
    """Request body for `POST /api/v1/predictive/scan`."""

    lookback_hours: int = Field(default=24, ge=1, le=168)
    notify_telegram: bool = False


class PredictiveAnalyzePayload(BaseModel):
    """Request body for ad-hoc deterministic series analysis via `POST /api/v1/predictive/analyze`."""

    server_id: str = Field(min_length=1, max_length=128)
    metric: str = Field(min_length=1, max_length=128)
    points: list[TimeSeriesPoint] = Field(min_length=1, max_length=2000)
    baseline_points: list[TimeSeriesPoint | float] | None = None
    threshold: float = 95.0
    domain: str = "vm"
    warn_within_hours: float = Field(default=24.0, gt=0.0, le=720.0)
    critical_within_hours: float = Field(default=4.0, gt=0.0, le=168.0)
    z_threshold: float = Field(default=3.0, gt=0.0, le=20.0)
    min_ratio: float = Field(default=2.2, ge=1.0, le=50.0)
    min_abs_delta: float = Field(default=10.0, ge=0.0)


class PredictiveAnalyzeResponse(BaseModel):
    """Response payload for `POST /api/v1/predictive/analyze`."""

    server_id: str
    metric: str
    warning_count: int
    warnings: list[PredictiveWarning] = Field(default_factory=list)


class RunbookCatalogResponse(BaseModel):
    """Response payload for `GET /api/v1/runbooks` matching Management Backend & Grafana UI contract."""

    total: int
    runbooks: list[dict[str, Any]] = Field(default_factory=list)


def _get_secret_value(settings: Any, attr_name: str) -> str:
    """Safely extract a stripped secret string from `AIOpsSettings`."""
    raw = getattr(settings, attr_name, None)
    if raw is None:
        return ""
    if hasattr(raw, "get_secret_value"):
        return str(raw.get_secret_value()).strip()
    return str(raw).strip()


def _verify_webhook_secret(
    request: Request,
    x_aiops_webhook_token: str | None,
    authorization: str | None = None,
) -> None:
    """Verify shared Grafana webhook token (`AIOPS_WEBHOOK_SECRET`), failing closed in production.

    Accepts either `X-AIOps-Webhook-Token: <secret>` or `Authorization: Bearer <secret>`
    (Grafana's native webhook `authorization_scheme: Bearer` setting).
    """
    settings = request.app.state.sasa_agent.settings
    expected = _get_secret_value(settings, "AIOPS_WEBHOOK_SECRET")
    if not expected:
        if settings.AIOPS_ENV == "production":
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="AIOPS_WEBHOOK_SECRET must be configured in production.",
            )
        return
    provided = (x_aiops_webhook_token or "").strip()
    if not provided and authorization:
        auth_val = authorization.strip()
        if auth_val.lower().startswith("bearer "):
            provided = auth_val[7:].strip()
    if not provided or not hmac.compare_digest(expected, provided):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or missing X-AIOps-Webhook-Token header.",
        )


def _verify_internal_api_key(
    request: Request,
    x_aiops_api_key: str | None,
    authorization: str | None,
) -> None:
    """Verify `X-AIOps-API-Key` or `Authorization: Bearer <key>` against `AIOPS_INTERNAL_API_KEY`."""
    settings = request.app.state.sasa_agent.settings
    expected = _get_secret_value(settings, "AIOPS_INTERNAL_API_KEY")
    if not expected:
        if settings.AIOPS_ENV == "production":
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="AIOPS_INTERNAL_API_KEY must be configured in production.",
            )
        return

    provided = (x_aiops_api_key or "").strip()
    if not provided and authorization:
        auth_val = authorization.strip()
        if auth_val.lower().startswith("bearer "):
            provided = auth_val[7:].strip()

    if not provided or not hmac.compare_digest(expected, provided):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or missing internal API key.",
        )


def _verify_telegram_webhook_secret(
    request: Request,
    x_telegram_bot_api_secret_token: str | None,
) -> None:
    """Verify Telegram's `X-Telegram-Bot-Api-Secret-Token` header, failing closed in production."""
    settings = request.app.state.sasa_agent.settings
    expected = _get_secret_value(settings, "TELEGRAM_WEBHOOK_SECRET")
    if not expected:
        if settings.AIOPS_ENV == "production":
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="TELEGRAM_WEBHOOK_SECRET must be configured in production.",
            )
        return
    provided = (x_telegram_bot_api_secret_token or "").strip()
    if not provided or not hmac.compare_digest(expected, provided):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or missing X-Telegram-Bot-Api-Secret-Token header.",
        )


@router.post("/webhooks/grafana", response_model=WebhookProcessingResult)
async def receive_grafana_webhook(
    payload: AlertWebhookPayload,
    request: Request,
    x_aiops_webhook_token: str | None = Header(default=None),
    authorization: str | None = Header(default=None),
    x_correlation_id: str | None = Header(default=None),
) -> WebhookProcessingResult:
    """Ingest a Grafana alert webhook and run the full Jev + RAG + MCP + SaSa AI + Telegram pipeline."""
    _verify_webhook_secret(request, x_aiops_webhook_token, authorization)
    agent = request.app.state.sasa_agent
    try:
        return await agent.process_webhook(payload, correlation_id=x_correlation_id)
    except GuardrailViolationError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc


@router.post("/decision/evaluate", response_model=PolicyDecision)
async def evaluate_decision(
    payload: JevDecisionRequest,
    request: Request,
    x_aiops_api_key: str | None = Header(default=None),
    authorization: str | None = Header(default=None),
) -> PolicyDecision:
    """Directly test Task 2: Jev Decision Model + Deterministic Policy Gate."""
    _verify_internal_api_key(request, x_aiops_api_key, authorization)
    agent = request.app.state.sasa_agent
    try:
        InputSanitizer.inspect_text(payload.alert_name, field_name="alert_name")
        InputSanitizer.inspect_text(payload.summary, field_name="summary")
        jev_resp = await agent.jev_client.evaluate(payload)
        return agent.policy_gate.enforce(jev_resp)
    except GuardrailViolationError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Jev decision evaluation failed: {exc}",
        ) from exc


@router.post("/agent/infer", response_model=InferenceResponse)
async def direct_agent_infer(
    payload: DirectInferencePayload,
    request: Request,
    x_aiops_api_key: str | None = Header(default=None),
    authorization: str | None = Header(default=None),
) -> dict[str, Any] | InferenceResponse:
    """Directly test Task 1: DeepSeek (Ollama or Cloud API) / Gemini inference."""
    _verify_internal_api_key(request, x_aiops_api_key, authorization)
    agent = request.app.state.sasa_agent
    try:
        clean_prompt = InputSanitizer.inspect_text(payload.prompt, field_name="prompt")
        sys_prompt = payload.system_prompt or build_system_prompt(agent.settings.AIOPS_AGENT_NAME)
        return await agent.llm_provider.generate(
            InferenceRequest(
                system_prompt=sys_prompt,
                user_prompt=clean_prompt,
                temperature=payload.temperature,
                max_tokens=payload.max_tokens,
                response_json=payload.response_json,
            )
        )
    except GuardrailViolationError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    except ProviderError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc


@router.get("/mcp/tools", response_model=list[MCPToolDefinition])
async def list_mcp_tools(
    request: Request,
    x_aiops_api_key: str | None = Header(default=None),
    authorization: str | None = Header(default=None),
) -> list[MCPToolDefinition]:
    """List all registered MCP diagnostic tools available to SaSa AI."""
    _verify_internal_api_key(request, x_aiops_api_key, authorization)
    return request.app.state.sasa_agent.mcp_tools.list_tools()


@router.post("/mcp/call", response_model=MCPToolCallResult)
async def call_mcp_tool(
    payload: MCPToolInvokePayload,
    request: Request,
    x_aiops_api_key: str | None = Header(default=None),
    authorization: str | None = Header(default=None),
) -> MCPToolCallResult:
    """Invoke a registered MCP tool (`query_prometheus`, `query_domain_metrics`, `get_server_context`, etc.)."""
    _verify_internal_api_key(request, x_aiops_api_key, authorization)
    agent = request.app.state.sasa_agent
    try:
        return await agent.mcp_tools.invoke_tool(payload.tool_name, payload.arguments)
    except (GuardrailViolationError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc


@router.post("/rag/search", response_model=list[RunbookRetrievalResult])
async def search_rag_runbooks(
    payload: RAGSearchPayload,
    request: Request,
    x_aiops_api_key: str | None = Header(default=None),
    authorization: str | None = Header(default=None),
) -> list[RunbookRetrievalResult]:
    """Directly query the Runbook RAG Pipeline."""
    _verify_internal_api_key(request, x_aiops_api_key, authorization)
    agent = request.app.state.sasa_agent
    try:
        clean_query = InputSanitizer.inspect_text(payload.query, field_name="query")
        retrieve_kwargs: dict[str, Any] = {
            "os_type": payload.os_type,
            "service": payload.service,
            "top_k": payload.top_k,
        }
        if payload.domain is not None and "domain" in inspect.signature(agent.rag_pipeline.retrieve).parameters:
            retrieve_kwargs["domain"] = payload.domain
        return agent.rag_pipeline.retrieve(clean_query, **retrieve_kwargs)
    except GuardrailViolationError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc


@router.post("/assistant/chat", response_model=AssistantChatResponse)
async def assistant_chat(
    payload: AssistantChatRequest,
    request: Request,
    x_aiops_api_key: str | None = Header(default=None),
    authorization: str | None = Header(default=None),
) -> AssistantChatResponse:
    """Conversational SaSa AI Assistant endpoint backed by Fleet PromQL, PredictiveMonitor, and RAG."""
    _verify_internal_api_key(request, x_aiops_api_key, authorization)
    agent = request.app.state.sasa_agent
    try:
        return await agent.assistant.chat(
            payload.message,
            history=[turn.model_dump() for turn in payload.history],
            language=payload.language,
            reasoning_mode=payload.reasoning_mode,
        )
    except (GuardrailViolationError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc


@router.post("/predictive/scan", response_model=PredictiveScanReport)
async def predictive_fleet_scan(
    payload: PredictiveScanPayload,
    request: Request,
    x_aiops_api_key: str | None = Header(default=None),
    authorization: str | None = Header(default=None),
) -> PredictiveScanReport:
    """Scan fleet AMP time series for exhaustion forecasts and same-hour anomaly spikes."""
    _verify_internal_api_key(request, x_aiops_api_key, authorization)
    agent = request.app.state.sasa_agent
    report = await agent.predictive_monitor.scan_fleet(
        lookback_hours=payload.lookback_hours,
    )
    if payload.notify_telegram and report.warnings:
        sent_count = 0
        for warning in report.warnings:
            receipt = await agent.telegram_service.notify_predictive_warning(warning)
            if receipt.sent_live:
                sent_count += 1
        report = report.model_copy(update={"early_alerts_sent": sent_count})
    return report


@router.post("/predictive/analyze", response_model=PredictiveAnalyzeResponse)
async def predictive_analyze_series(
    payload: PredictiveAnalyzePayload,
    request: Request,
    x_aiops_api_key: str | None = Header(default=None),
    authorization: str | None = Header(default=None),
) -> PredictiveAnalyzeResponse:
    """Run deterministic exhaustion forecasting and hourly spike detection on supplied points."""
    _verify_internal_api_key(request, x_aiops_api_key, authorization)
    agent = request.app.state.sasa_agent
    try:
        clean_server = InputSanitizer.inspect_text(payload.server_id, field_name="server_id")
        clean_metric = InputSanitizer.inspect_text(payload.metric, field_name="metric")
        clean_domain = InputSanitizer.inspect_text(payload.domain, field_name="domain")
    except GuardrailViolationError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc

    warnings = agent.predictive_monitor.analyze_series(
        clean_server,
        clean_metric,
        payload.points,
        baseline_points=payload.baseline_points,
        threshold=payload.threshold,
        domain=clean_domain,
        warn_within_hours=payload.warn_within_hours,
        critical_within_hours=payload.critical_within_hours,
        z_threshold=payload.z_threshold,
        min_ratio=payload.min_ratio,
        min_abs_delta=payload.min_abs_delta,
    )
    return PredictiveAnalyzeResponse(
        server_id=clean_server,
        metric=clean_metric,
        warning_count=len(warnings),
        warnings=warnings,
    )


@router.get("/runbooks", response_model=RunbookCatalogResponse)
async def list_runbooks_catalog(
    request: Request,
    x_aiops_api_key: str | None = Header(default=None),
    authorization: str | None = Header(default=None),
) -> RunbookCatalogResponse:
    """Return all indexed InfraPulse SRE runbooks with structured prechecks, postchecks, and rollback."""
    _verify_internal_api_key(request, x_aiops_api_key, authorization)
    agent = request.app.state.sasa_agent
    items = agent.rag_pipeline.list_runbooks()
    return RunbookCatalogResponse(total=len(items), runbooks=items)


class RuntimeSettingsUpdatePayload(BaseModel):
    """Partial or full Tab 1 + Tab 2 runtime settings update payload."""

    telegram_admin_chat_id: str | None = None
    bot_language: str | None = None
    telegram_notifications_enabled: bool | None = None
    telegram_approval_ttl_seconds: int | None = None
    default_provider: str | None = None
    enable_provider_fallback: bool | None = None
    deepseek_model: str | None = None
    deepseek_reasoning_model: str | None = None
    gemini_model: str | None = None
    dedup_cooldown_seconds: int | None = None
    cache_ttl_seconds: int | None = None


class TelegramTestPayload(BaseModel):
    """Optional custom note for a live Telegram connectivity test."""

    message: str | None = Field(default=None, max_length=500)


@router.get("/settings/runtime")
async def get_runtime_settings(
    request: Request,
    x_aiops_api_key: str | None = Header(default=None),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """Return sanitized runtime settings snapshot for Admin Settings UI."""
    _verify_internal_api_key(request, x_aiops_api_key, authorization)
    agent = request.app.state.sasa_agent
    return agent.get_runtime_settings()


@router.put("/settings/runtime")
async def update_runtime_settings(
    payload: RuntimeSettingsUpdatePayload,
    request: Request,
    x_aiops_api_key: str | None = Header(default=None),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """Hot-reload Tab 1 + Tab 2 settings in memory after persistence to AWS SSM."""
    _verify_internal_api_key(request, x_aiops_api_key, authorization)
    agent = request.app.state.sasa_agent
    try:
        updated = agent.apply_runtime_settings(payload.model_dump(exclude_none=True))
        request.app.state.settings = agent.settings
        # Start polling lazily if bot just became configured & polling flag is on
        if (
            bool(getattr(agent.settings, "TELEGRAM_POLLING_ENABLED", False))
            and agent.telegram_service.is_bot_configured
            and not agent.telegram_service.is_polling_active
        ):
            await agent.telegram_service.start_polling()
        return updated
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc


@router.post("/settings/telegram/test")
async def test_telegram_delivery(
    payload: TelegramTestPayload,
    request: Request,
    x_aiops_api_key: str | None = Header(default=None),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """Send a live test message to configured Telegram admin chat IDs."""
    _verify_internal_api_key(request, x_aiops_api_key, authorization)
    agent = request.app.state.sasa_agent
    try:
        clean_note = (
            InputSanitizer.inspect_text(payload.message, field_name="message")
            if payload.message
            else None
        )
    except GuardrailViolationError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    receipt = await agent.telegram_service.send_test_message(custom_message=clean_note)
    return {
        "ok": receipt.sent_live,
        "sent_live": receipt.sent_live,
        "bot_configured": receipt.bot_configured,
        "chat_ids": agent.telegram_service.admin_chat_ids,
        "language": agent.telegram_service.bot_language,
        "telegram_message_id": receipt.telegram_message_id,
        "detail": receipt.detail,
    }


@router.post("/integrations/telegram/webhook", response_model=ApprovalRecord | TelegramChatReply)
async def telegram_approval_callback(
    payload: dict[str, Any],
    request: Request,
    x_telegram_bot_api_secret_token: str | None = Header(default=None),
) -> ApprovalRecord | TelegramChatReply:
    """Process an authorized Telegram HITL `callback_query` OR interactive Chat `message` update."""
    _verify_telegram_webhook_secret(request, x_telegram_bot_api_secret_token)
    agent = request.app.state.sasa_agent
    try:
        if isinstance(payload, dict) and "message" in payload and "callback_query" not in payload:
            return await agent.telegram_service.process_chat_message(payload)

        callback_payload = agent.telegram_service.parse_telegram_update(payload)
        record = agent.telegram_service.process_callback(callback_payload)
        if hasattr(agent, "management_client"):
            await agent.management_client.record_decision_by_approval(
                approval_id=record.approval_id,
                decision=record.status.value,
                decided_by=f"telegram:{record.decided_by or callback_payload.user_id}",
            )
        await agent.telegram_service.answer_callback_query(
            callback_payload.callback_id,
            f"Decision recorded: {record.status.value.upper()} ({record.approval_id})",
        )
        return record
    except PermissionError as exc:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(exc),
        ) from exc
    except KeyError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        ) from exc
    except (GuardrailViolationError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
