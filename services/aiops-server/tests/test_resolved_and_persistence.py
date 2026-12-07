"""Tests for Telegram RESOLVED alerts, Management DB incident persistence, and server name fallback."""

from __future__ import annotations

import json
import httpx
import pytest

from app.agent.sasa_agent import SaSaAgent
from app.approvals.telegram import TelegramHITLService
from app.config import AIOpsSettings
from app.integrations.management_client import ManagementIncidentClient
from app.providers.base import BaseLLMProvider, InferenceRequest, InferenceResponse
from app.schemas.alert import AlertWebhookPayload
from app.tools.mcp_tools import MCPToolRegistry


class _StubLLM(BaseLLMProvider):
    provider_name = "deepseek"
    model_name = "deepseek-chat"

    async def generate(self, request: InferenceRequest, **kwargs: object) -> InferenceResponse:
        return InferenceResponse(
            provider_name="deepseek",
            backend_mode="api",
            model_name="deepseek-chat",
            content=json.dumps(
                {
                    "summary": "SSL cert expiring soon",
                    "evidence": ["days_remaining=14"],
                    "possible_causes": ["Renewal timer stopped"],
                    "recommended_action_id": "reprobe-ssl-target",
                    "confidence": 0.91,
                    "understanding": "Certificate approaches expiry window.",
                    "proposed_resolution": "Renew certificate and reprobe.",
                    "expected_impact": "No downtime.",
                }
            ),
        )

    async def health_check(self) -> dict[str, object]:
        return {"provider": "deepseek", "configured": True, "reachable": True}


@pytest.mark.asyncio
async def test_resolved_alert_notifies_telegram_and_marks_db_resolved() -> None:
    sent_tg: list[dict[str, object]] = []
    mgmt_calls: list[tuple[str, str, dict[str, object]]] = []

    def tg_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        sent_tg.append(body)
        return httpx.Response(200, json={"ok": True, "result": {"message_id": 777}})

    def mgmt_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else {}
        mgmt_calls.append((request.method, request.url.path, body))
        if request.url.path == "/api/v1/aiops/incidents/resolve":
            return httpx.Response(200, json={"resolved": 1})
        return httpx.Response(201, json={"id": "11111111-1111-4111-8111-111111111111"})

    settings = AIOpsSettings.from_env(
        TELEGRAM_BOT_TOKEN="123456:TESTTOKEN",
        TELEGRAM_ADMIN_CHAT_ID="999000111",
        MANAGEMENT_API_BASE_URL="http://mgmt.internal:3001",
        MANAGEMENT_API_TOKEN="internal-token-123",
    )
    tg_client = httpx.AsyncClient(transport=httpx.MockTransport(tg_handler))
    mgmt_client = httpx.AsyncClient(transport=httpx.MockTransport(mgmt_handler))
    try:
        agent = SaSaAgent(
            settings,
            llm_provider=_StubLLM(),
            telegram_service=TelegramHITLService(settings, http_client=tg_client),
            management_client=ManagementIncidentClient(settings, http_client=mgmt_client),
        )
        payload = AlertWebhookPayload.model_validate(
            {
                "status": "resolved",
                "alerts": [
                    {
                        "status": "resolved",
                        "labels": {
                            "alertname": "SSLCertExpiringWarning",
                            "severity": "warning",
                            "domain": "ssl",
                            "server_id": "ssl-linux-vm",
                            "endpoint": "api.infrapulse.local:443",
                        },
                        "annotations": {"summary": "Certificate renewed cleanly"},
                        "fingerprint": "fp-resolved-test",
                    }
                ],
            }
        )
        res = await agent.process_webhook(payload)
        assert res.telegram_receipt is not None
        assert res.telegram_receipt["sent_live"] is True
        assert res.telegram_receipt["telegram_message_id"] == 777
        assert len(sent_tg) == 1
        assert "🟢 [RESOLVED - INCIDENT CLEARED]" in str(sent_tg[0]["text"])
        assert ("POST", "/api/v1/aiops/incidents/resolve", {"fingerprint": "fp-resolved-test"}) in mgmt_calls
    finally:
        await tg_client.aclose()
        await mgmt_client.aclose()


@pytest.mark.asyncio
async def test_firing_and_telegram_approval_persisted_to_management_db() -> None:
    mgmt_calls: list[tuple[str, str, dict[str, object]]] = []
    tg_calls: list[str] = []

    def tg_handler(request: httpx.Request) -> httpx.Response:
        tg_calls.append(request.url.path)
        if request.url.path.endswith("/sendMessage"):
            return httpx.Response(200, json={"ok": True, "result": {"message_id": 888}})
        if request.url.path.endswith("/answerCallbackQuery"):
            return httpx.Response(200, json={"ok": True})
        return httpx.Response(200, json={"ok": True, "result": []})

    def mgmt_handler(request: httpx.Request) -> httpx.Response:
        assert request.headers.get("authorization") == "Bearer internal-token-123"
        body = json.loads(request.content.decode("utf-8")) if request.content else {}
        mgmt_calls.append((request.method, request.url.path, body))
        if request.method == "POST" and request.url.path == "/api/v1/aiops/incidents":
            return httpx.Response(201, json={"id": "22222222-2222-4222-8222-222222222222"})
        if request.method == "PATCH" and "/decision" in request.url.path:
            return httpx.Response(200, json={"id": "22222222-2222-4222-8222-222222222222", "approvalStatus": "approved"})
        return httpx.Response(404, json={"code": "not_found"})

    settings = AIOpsSettings.from_env(
        TELEGRAM_BOT_TOKEN="123456:TESTTOKEN",
        TELEGRAM_ADMIN_CHAT_ID="999000111",
        MANAGEMENT_API_BASE_URL="http://mgmt.internal:3001",
        MANAGEMENT_API_TOKEN="internal-token-123",
    )
    tg_client = httpx.AsyncClient(transport=httpx.MockTransport(tg_handler))
    mgmt_client = httpx.AsyncClient(transport=httpx.MockTransport(mgmt_handler))
    try:
        agent = SaSaAgent(
            settings,
            llm_provider=_StubLLM(),
            telegram_service=TelegramHITLService(settings, http_client=tg_client),
            management_client=ManagementIncidentClient(settings, http_client=mgmt_client),
        )
        payload = AlertWebhookPayload.model_validate(
            {
                "status": "firing",
                "alerts": [
                    {
                        "status": "firing",
                        "labels": {
                            "alertname": "SSLCertExpiringWarning",
                            "severity": "warning",
                            "domain": "ssl",
                            "server_id": "ssl-linux-vm",
                            "endpoint": "api.infrapulse.local:443",
                        },
                        "annotations": {"summary": "Cert expiring in 14d"},
                        "fingerprint": "fp-hitl-persist-1",
                    }
                ],
            }
        )
        res = await agent.process_webhook(payload)
        assert res.telegram_receipt is not None
        approval_id = res.telegram_receipt["approval_id"]
        assert approval_id

        post_calls = [c for c in mgmt_calls if c[0] == "POST" and c[1] == "/api/v1/aiops/incidents"]
        assert len(post_calls) == 1
        assert post_calls[0][2]["approvalId"] == approval_id
        assert post_calls[0][2]["approvalStatus"] == "pending"

        # Simulate clicking Approve via polling hook
        record = agent.telegram_service.process_callback(
            {
                "callback_id": "cb-persist-1",
                "chat_id": "999000111",
                "user_id": "999000111",
                "data": f"approve|{approval_id}|reprobe-ssl-target",
            }
        )
        assert agent.telegram_service._on_decision is not None
        await agent.telegram_service._on_decision(record)

        patch_calls = [c for c in mgmt_calls if c[0] == "PATCH" and approval_id in c[1]]
        assert len(patch_calls) == 1
        assert patch_calls[0][2]["decision"] == "approved"
    finally:
        await tg_client.aclose()
        await mgmt_client.aclose()


@pytest.mark.asyncio
async def test_mcp_get_server_context_falls_back_to_name_lookup() -> None:
    def mgmt_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/servers/ssl-linux-vm":
            return httpx.Response(400, json={"code": "invalid_request"})
        if request.url.path == "/api/v1/servers" and request.url.params.get("name") == "ssl-linux-vm":
            return httpx.Response(
                200,
                json={
                    "items": [
                        {
                            "id": "f3eadc9e-40b0-4c5a-aecb-5bfcecfa3a17",
                            "name": "ssl-linux-vm",
                            "os": "linux",
                            "environment": "lab",
                            "dashboardContext": {
                                "platform": "linux",
                                "nodeId": "mi-0ab962107e338a5ac",
                            },
                            "onboarding": {
                                "state": "Success",
                                "monitoring": {"health": "Fresh"},
                            },
                        }
                    ],
                    "next_cursor": None,
                },
            )
        return httpx.Response(404)

    settings = AIOpsSettings.from_env(
        MANAGEMENT_API_BASE_URL="http://mgmt.internal:3001",
        MANAGEMENT_API_TOKEN="internal-token-123",
    )
    client = httpx.AsyncClient(transport=httpx.MockTransport(mgmt_handler))
    try:
        tools = MCPToolRegistry(settings=settings, http_client=client)
        res = await tools.get_server_context(server_id="ssl-linux-vm")
        assert res.success is True
        assert res.degraded is False
        assert res.source == "management_api_live"
        assert res.data["managed_node_id"] == "mi-0ab962107e338a5ac"
        assert res.data["monitoring_health"] == "Fresh"
    finally:
        await client.aclose()


@pytest.mark.asyncio
async def test_telegram_polling_clears_stale_webhook_and_persists_fallback() -> None:
    calls: list[str] = []
    sent_notes: list[str] = []
    webhook_active = {"value": True}

    def tg_handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        if request.url.path.endswith("/deleteWebhook"):
            webhook_active["value"] = False
            return httpx.Response(200, json={"ok": True, "result": True})
        if request.url.path.endswith("/getUpdates"):
            if webhook_active["value"]:
                return httpx.Response(409, json={"ok": False, "error_code": 409})
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "result": [
                        {
                            "update_id": 77,
                            "callback_query": {
                                "id": "cb-77",
                                "from": {"id": 999000111},
                                "message": {"chat": {"id": 999000111}},
                                "data": "approve|apr-restart123|renew-ssl-certificate",
                            },
                        }
                    ],
                },
            )
        if request.url.path.endswith("/answerCallbackQuery"):
            return httpx.Response(200, json={"ok": True})
        if request.url.path.endswith("/sendMessage"):
            body = json.loads(request.content.decode("utf-8"))
            sent_notes.append(str(body.get("text", "")))
            return httpx.Response(200, json={"ok": True, "result": {"message_id": 901}})
        return httpx.Response(404)

    settings = AIOpsSettings.from_env(
        TELEGRAM_BOT_TOKEN="123456:TESTTOKEN",
        TELEGRAM_ADMIN_CHAT_ID="999000111",
        TELEGRAM_POLLING_ENABLED=True,
    )
    tg_client = httpx.AsyncClient(transport=httpx.MockTransport(tg_handler))
    fallback_recorded: list[tuple[str, str, str]] = []

    async def fallback(approval_id: str, decision: str, decided_by: str) -> tuple[int, dict[str, object] | None]:
        fallback_recorded.append((approval_id, decision, decided_by))
        return (200, {"alertName": "SSLCertExpiringWarning", "serverId": "ssl-linux-vm"})

    try:
        tg = TelegramHITLService(settings, http_client=tg_client)
        tg.set_decision_hooks(on_decision_fallback=fallback)
        # First poll hits 409 -> automatically clears stale webhook
        await tg.poll_updates_once()
        assert webhook_active["value"] is False
        assert any(p.endswith("/deleteWebhook") for p in calls)
        # Second poll picks up queued update and persists via DB fallback
        await tg.poll_updates_once()
        assert fallback_recorded == [("apr-restart123", "approved", "telegram:999000111")]
        assert any("Đã lưu quyết định APPROVED vào database" in n for n in sent_notes)
    finally:
        await tg_client.aclose()


@pytest.mark.asyncio
async def test_mcp_get_load_test_context_detects_active_run_for_vm() -> None:
    def mgmt_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/load-tests/runs":
            return httpx.Response(
                200,
                json={
                    "executorConfigured": True,
                    "items": [
                        {
                            "id": "11111111-1111-4111-8111-111111111111",
                            "name": "API Stress Test",
                            "engine": "k6",
                            "status": "RUNNING",
                            "targetUrl": "https://api.example.com/health",
                            "targetServerId": "f3eadc9e-40b0-4c5a-aecb-5bfcecfa3a17",
                            "targetServerName": "vm",
                            "concurrency": 50,
                            "durationSeconds": 60,
                            "workerCount": 2,
                            "startedAt": "2026-12-05T16:00:00Z",
                            "finishedAt": None,
                            "resultSummary": None,
                        }
                    ],
                },
            )
        return httpx.Response(404)

    settings = AIOpsSettings.from_env(
        MANAGEMENT_API_BASE_URL="http://mgmt.internal:3001",
        MANAGEMENT_API_TOKEN="internal-token-123",
    )
    client = httpx.AsyncClient(transport=httpx.MockTransport(mgmt_handler))
    try:
        tools = MCPToolRegistry(settings=settings, http_client=client)
        res = await tools.invoke_tool("get_load_test_context", {"server_id": "vm"})
        assert res.success is True
        assert res.degraded is False
        assert res.source == "management_api_live"
        assert res.data["active_count"] == 1
        assert "ACTIVE LOAD TEST DETECTED" in res.formatted_context
    finally:
        await client.aclose()
