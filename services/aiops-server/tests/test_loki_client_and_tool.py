"""Unit tests for Grafana Loki client, LogQL injection safety, secret redaction,
MCP `query_loki_logs` tool, SaSa Agent RCA log enrichment, and Chat tool-calling.
"""

from __future__ import annotations

import json
import time
from typing import Any

import httpx
import pytest

from app.agent.sasa_agent import SaSaAgent
from app.chat.assistant import SaSaAssistant
from app.config import AIOpsSettings
from app.predictive.monitor import PredictiveMonitor
from app.providers.base import BaseLLMProvider, InferenceRequest, InferenceResponse, ToolCallSpec
from app.rag.runbook_rag import RunbookRAGPipeline
from app.schemas.alert import AlertWebhookPayload
from app.tools.loki_client import LokiClient, build_logql, redact_log_line
from app.tools.mcp_tools import MCPToolRegistry


def test_build_logql_escapes_injection_and_selects_sources() -> None:
    expr = build_logql(
        server_id='1072d481-9fe6-410d-94df-e2cf8bf0c84d"} |= "pwn',
        source="docker",
        container="demo-web-2",
        keyword="502 (bad) gateway.*",
    )
    assert expr.startswith('{server_id="1072d481-9fe6-410d-94df-e2cf8bf0c84d\\"} |= \\"pwn", job="docker", container="demo-web-2"}')
    assert '|~ "(?i)' in expr
    assert "502" in expr

    # Default 'all' without container/unit uses union regex across allowlisted jobs
    assert build_logql(source="all") == '{job=~"docker|systemd|windows"}'
    # Container hint implies docker job when source == 'all'
    assert build_logql(server_id="srv-1", source="all", container="nginx") == '{server_id="srv-1", job="docker", container="nginx"}'
    # Unknown source falls back safely to 'all'
    assert build_logql(source="invalid_job") == '{job=~"docker|systemd|windows"}'


def test_redact_log_line_masks_secrets_and_clamps_length() -> None:
    raw = (
        "2026/12/13 [error] Authorization: Bearer supersecrettoken12345678 "
        "password=myPass999 api_key=sk-1234567890abcdef key=AKIAIOSFODNN7EXAMPLE "
        "db=postgresql://user:pass@host:5432/neondb"
    )
    redacted = redact_log_line(raw)
    assert "supersecrettoken12345678" not in redacted
    assert "myPass999" not in redacted
    assert "sk-1234567890abcdef" not in redacted
    assert "AKIAIOSFODNN7EXAMPLE" not in redacted
    assert "user:pass@host" not in redacted
    assert "Bearer [REDACTED]" in redacted
    assert "password=[REDACTED]" in redacted
    assert "[REDACTED_AWS_KEY]" in redacted

    long_line = "x" * 600
    clamped = redact_log_line(long_line, max_length=100)
    assert len(clamped) == 100
    assert clamped.endswith("...")


@pytest.mark.asyncio
async def test_loki_client_and_mcp_tool_live_query_and_unconfigured_fallback() -> None:
    # 1. Unconfigured fail-open
    unconfigured = MCPToolRegistry(settings=AIOpsSettings(LOKI_ENDPOINT=""))
    res_unconf = await unconfigured.query_loki_logs(server_id="srv-1", source="docker")
    assert res_unconf.success is False
    assert res_unconf.degraded is True
    assert res_unconf.source == "loki_unconfigured"

    # 2. Live mock query_range
    now_ns = time.time_ns()
    captured: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["path"] = request.url.path
        captured["params"] = dict(request.url.params)
        return httpx.Response(
            200,
            json={
                "status": "success",
                "data": {
                    "resultType": "streams",
                    "result": [
                        {
                            "stream": {
                                "server_id": "1072d481-9fe6-410d-94df-e2cf8bf0c84d",
                                "job": "docker",
                                "container": "demo-web-2",
                                "platform": "linux",
                            },
                            "values": [
                                [str(now_ns - 5_000_000_000), "2026/12/13 [error] connect() failed (111: Connection refused) while connecting to upstream"],
                                [str(now_ns), "2026/12/13 [warn] Authorization: Bearer verysecret987654321 rejected"],
                            ],
                        }
                    ],
                },
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        loki_client = LokiClient(endpoint="http://10.42.1.17:3100", http_client=http_client)
        registry = MCPToolRegistry(
            settings=AIOpsSettings(LOKI_ENDPOINT="http://10.42.1.17:3100"),
            loki_client=loki_client,
        )
        res = await registry.invoke_tool(
            "query_loki_logs",
            {
                "server_id": "1072d481-9fe6-410d-94df-e2cf8bf0c84d",
                "source": "docker",
                "container": "demo-web-2",
                "window_minutes": 15,
                "limit": 20,
            },
        )

    assert captured["path"] == "/loki/api/v1/query_range"
    assert res.success is True
    assert res.degraded is False
    assert res.data["count"] == 2
    assert "verysecret987654321" not in res.formatted_context
    assert "Bearer [REDACTED]" in res.formatted_context
    assert "Connection refused" in res.formatted_context
    assert "<untrusted_telemetry>" in res.formatted_context


class _StubRCAProvider(BaseLLMProvider):
    @property
    def provider_name(self) -> str:
        return "deepseek"

    @property
    def model_name(self) -> str:
        return "deepseek-chat"

    def __init__(self) -> None:
        self.last_user_prompt: str = ""

    async def health_check(self) -> dict[str, object]:
        return {"ok": True}

    async def generate(self, request: InferenceRequest) -> InferenceResponse:
        self.last_user_prompt = request.user_prompt
        return InferenceResponse(
            provider_name="deepseek",
            backend_mode="mock",
            model_name="deepseek-chat",
            content=json.dumps(
                {
                    "summary": "Container demo-web-2 unhealthy do lỗi upstream Connection refused.",
                    "evidence": ["Loki log: connect() failed (111: Connection refused)"],
                    "possible_causes": ["Upstream backend dừng hoặc sai cổng"],
                    "recommended_action_id": "restart-approved-container",
                    "risk_level": "medium",
                    "confidence": 0.91,
                    "requires_approval": True,
                    "understanding": "Log container từ Loki cho thấy Nginx không kết nối được upstream.",
                    "proposed_resolution": "1. Kiểm tra upstream. 2. Duyệt restart demo-web-2.",
                    "expected_impact": "Restart container gây gián đoạn < 5 giây.",
                    "intended_tools": ["query_domain_metrics", "query_loki_logs", "search_runbook"],
                }
            ),
            latency_ms=12.0,
        )


@pytest.mark.asyncio
async def test_sasa_agent_stage6_enriches_container_rca_with_loki_logs() -> None:
    now_ns = time.time_ns()

    def loki_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "status": "success",
                "data": {
                    "resultType": "streams",
                    "result": [
                        {
                            "stream": {
                                "server_id": "1072d481-9fe6-410d-94df-e2cf8bf0c84d",
                                "job": "docker",
                                "container": "demo-web-2",
                            },
                            "values": [
                                [str(now_ns), "nginx: [error] upstream timed out (110: Connection timed out)"],
                            ],
                        }
                    ],
                },
            },
        )

    settings = AIOpsSettings(
        AIOPS_ENV="test",
        LOKI_ENDPOINT="http://10.42.1.17:3100",
        TELEGRAM_NOTIFICATIONS_ENABLED=False,
    )
    stub_llm = _StubRCAProvider()
    async with httpx.AsyncClient(transport=httpx.MockTransport(loki_handler)) as http_client:
        mcp = MCPToolRegistry(
            settings=settings,
            loki_client=LokiClient(settings, http_client=http_client),
        )
        agent = SaSaAgent(settings=settings, llm_provider=stub_llm, mcp_tools=mcp)
        payload = AlertWebhookPayload.model_validate(
            {
                "status": "firing",
                "alerts": [
                    {
                        "status": "firing",
                        "labels": {
                            "alertname": "ContainerUnhealthy",
                            "severity": "warning",
                            "domain": "container",
                            "server_id": "1072d481-9fe6-410d-94df-e2cf8bf0c84d",
                            "container": "demo-web-2",
                            "platform": "linux",
                        },
                        "annotations": {"summary": "Container demo-web-2 is unhealthy"},
                    }
                ],
            }
        )
        result = await agent.process_webhook(payload)

    assert "query_loki_logs" in result.trace.mcp_tools_executed
    assert "upstream timed out" in stub_llm.last_user_prompt


class _StubChatToolProvider(BaseLLMProvider):
    @property
    def provider_name(self) -> str:
        return "deepseek"

    @property
    def model_name(self) -> str:
        return "deepseek-chat"

    def __init__(self) -> None:
        self.calls = 0

    async def health_check(self) -> dict[str, object]:
        return {"ok": True}

    async def generate(self, request: InferenceRequest) -> InferenceResponse:
        self.calls += 1
        if self.calls == 1:
            return InferenceResponse(
                provider_name="deepseek",
                backend_mode="mock",
                model_name="deepseek-chat",
                content="",
                tool_calls=[
                    ToolCallSpec(
                        id="call_loki_1",
                        name="query_loki_logs",
                        arguments={
                            "server_id": "linux-01",
                            "source": "docker",
                            "container": "demo-web-2",
                            "window_minutes": 30,
                        },
                    )
                ],
                latency_ms=15.0,
            )
        return InferenceResponse(
            provider_name="deepseek",
            backend_mode="mock",
            model_name="deepseek-chat",
            content="Log Loki của `demo-web-2` trên `linux-01` ghi nhận lỗi `upstream 502 Bad Gateway`.",
            latency_ms=18.0,
        )


@pytest.mark.asyncio
async def test_sasa_chat_agentic_loop_calls_query_loki_logs_and_resolves_vm_name() -> None:
    now_ns = time.time_ns()
    captured_query: list[str] = []

    def transport_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/servers":
            return httpx.Response(
                200,
                json={
                    "items": [
                        {
                            "id": "1072d481-9fe6-410d-94df-e2cf8bf0c84d",
                            "name": "linux-01",
                            "os": "linux",
                            "environment": "test",
                        }
                    ]
                },
            )
        if request.url.path == "/loki/api/v1/query_range":
            captured_query.append(request.url.params.get("query", ""))
            return httpx.Response(
                200,
                json={
                    "status": "success",
                    "data": {
                        "resultType": "streams",
                        "result": [
                            {
                                "stream": {
                                    "server_id": "1072d481-9fe6-410d-94df-e2cf8bf0c84d",
                                    "job": "docker",
                                    "container": "demo-web-2",
                                },
                                "values": [
                                    [str(now_ns), "2026/12/13 [error] upstream 502 Bad Gateway"],
                                ],
                            }
                        ],
                    },
                },
            )
        return httpx.Response(404, json={"error": "not_found"})

    settings = AIOpsSettings(
        AIOPS_ENV="test",
        LOKI_ENDPOINT="http://10.42.1.17:3100",
        MANAGEMENT_API_BASE_URL="http://10.42.1.17:3001",
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(transport_handler)) as http_client:
        mcp = MCPToolRegistry(
            settings=settings,
            loki_client=LokiClient(settings, http_client=http_client),
            http_client=http_client,
        )
        assistant = SaSaAssistant(
            settings=settings,
            llm_provider=_StubChatToolProvider(),
            mcp_tools=mcp,
            rag_pipeline=RunbookRAGPipeline(),
            predictive_monitor=PredictiveMonitor(amp_client=mcp.amp_client),
        )
        resp = await assistant.chat("Kiểm tra log của container demo-web-2 trên linux-01", language="vi")

    assert any(step.tool_name == "query_loki_logs" for step in resp.reasoning_steps)
    assert any("1072d481-9fe6-410d-94df-e2cf8bf0c84d" in q for q in captured_query)
    assert any(q.startswith("LogQL:") for q in resp.promql_executed)
    assert "502 Bad Gateway" in resp.answer
