"""Unit tests for Tab 1 + Tab 2 runtime settings, hot-reload, bilingual Telegram, and SSM loader."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.agent.sasa_agent import SaSaAgent
from app.config import AIOpsSettings
from app.integrations.ssm_settings import load_runtime_overrides_from_ssm
from app.main import create_app
from app.schemas.alert import AlertItem, AlertStatus
from app.schemas.decision import ExecutionStrategy, JevDecisionResponse, PolicyDecision, SeverityTier
from app.schemas.rca import RCAReport


def _make_settings(**overrides: Any) -> AIOpsSettings:
    defaults: dict[str, Any] = {
        "AIOPS_ENV": "test",
        "AIOPS_INTERNAL_API_KEY": "test-internal-key",
        "AIOPS_WEBHOOK_SECRET": "test-webhook-secret",
        "TELEGRAM_BOT_TOKEN": "123456:TEST-BOT-TOKEN",
        "TELEGRAM_ADMIN_CHAT_ID": "6401531618",
        "AIOPS_BOT_LANGUAGE": "vi",
        "TELEGRAM_NOTIFICATIONS_ENABLED": True,
        "TELEGRAM_APPROVAL_TTL_SECONDS": 86400,
        "AIOPS_DEFAULT_PROVIDER": "deepseek",
        "AIOPS_ENABLE_PROVIDER_FALLBACK": True,
        "DEEPSEEK_MODE": "api",
        "DEEPSEEK_API_KEY": "sk-test-deepseek",
        "DEEPSEEK_MODEL": "deepseek-chat",
        "DEEPSEEK_REASONING_MODEL": "deepseek-reasoner",
        "GEMINI_MODEL": "gemini-2.5-flash",
        "AIOPS_DEDUP_COOLDOWN_SECONDS": 300,
        "AIOPS_CACHE_TTL_SECONDS": 600,
    }
    defaults.update(overrides)
    return AIOpsSettings(**defaults)


def test_runtime_settings_get_and_put_hot_reload() -> None:
    app = create_app(_make_settings())
    client = TestClient(app)
    headers = {"Authorization": "Bearer test-internal-key"}

    resp = client.get("/api/v1/settings/runtime", headers=headers)
    assert resp.status_code == 200
    body = resp.json()
    assert body["telegram_admin_chat_id"] == "6401531618"
    assert body["bot_language"] == "vi"
    assert body["bot_token_configured"] is True
    assert body["deepseek_key_configured"] is True
    # Secrets must never leak
    assert "TEST-BOT-TOKEN" not in json.dumps(body)
    assert "sk-test-deepseek" not in json.dumps(body)

    put_resp = client.put(
        "/api/v1/settings/runtime",
        headers=headers,
        json={
            "telegram_admin_chat_id": "6401531618, -1001234567890",
            "bot_language": "en",
            "telegram_notifications_enabled": False,
            "telegram_approval_ttl_seconds": 3600,
            "default_provider": "gemini",
            "enable_provider_fallback": False,
            "deepseek_model": "deepseek-reasoner",
            "dedup_cooldown_seconds": 120,
            "cache_ttl_seconds": 900,
        },
    )
    assert put_resp.status_code == 200
    updated = put_resp.json()
    assert updated["telegram_admin_chat_id"] == "6401531618,-1001234567890"
    assert updated["bot_language"] == "en"
    assert updated["telegram_notifications_enabled"] is False
    assert updated["telegram_approval_ttl_seconds"] == 3600
    assert updated["default_provider"] == "gemini"
    assert updated["enable_provider_fallback"] is False
    assert updated["deepseek_model"] == "deepseek-reasoner"
    assert updated["dedup_cooldown_seconds"] == 120
    assert updated["cache_ttl_seconds"] == 900

    agent: SaSaAgent = app.state.sasa_agent
    assert agent.deduplicator.cooldown_seconds == 120
    assert agent.response_cache.ttl_seconds == 900
    assert agent.telegram_service.approval_ttl_seconds == 3600
    assert agent.telegram_service.admin_chat_ids == ["6401531618", "-1001234567890"]
    assert agent.llm_provider.provider_name == "gemini"


def test_runtime_settings_rejects_invalid_chat_id_and_language() -> None:
    app = create_app(_make_settings())
    client = TestClient(app)
    headers = {"Authorization": "Bearer test-internal-key"}

    bad_chat = client.put(
        "/api/v1/settings/runtime",
        headers=headers,
        json={"telegram_admin_chat_id": "not-a-number"},
    )
    assert bad_chat.status_code == 400

    bad_lang = client.put(
        "/api/v1/settings/runtime",
        headers=headers,
        json={"bot_language": "fr"},
    )
    assert bad_lang.status_code == 400


@pytest.mark.asyncio
async def test_telegram_bilingual_cards_pause_and_multi_chat_test_message() -> None:
    sent_payloads: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent_payloads.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, json={"ok": True, "result": {"message_id": 777}})

    mock_http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    settings = _make_settings(
        TELEGRAM_ADMIN_CHAT_ID="6401531618,-100999888",
        AIOPS_BOT_LANGUAGE="vi",
    )
    agent = SaSaAgent(settings)
    agent.telegram_service._client = mock_http

    alert = AlertItem(
        alert_name="HighMemoryUsage",
        domain="vm",
        target_id="vm-01",
        server_id="srv-01",
        status=AlertStatus.FIRING,
        declared_severity="medium",
    )
    policy = PolicyDecision(
        severity=SeverityTier.MEDIUM,
        strategy=ExecutionStrategy.REQUEST_HITL_APPROVAL,
        requires_human_approval=True,
        allow_automated_execution=False,
        run_readonly_rca=True,
        policy_reason="medium requires approval",
        jev_decision=JevDecisionResponse(
            severity=SeverityTier.MEDIUM,
            confidence=0.9,
            reasoning="memory spike",
            candidate_action_id="restart-approved-service",
        ),
    )
    rca = RCAReport(
        summary="RAM tăng cao",
        evidence=["mem=92%"],
        possible_causes=["memory leak"],
        recommended_action_id="restart-approved-service",
        risk_level=SeverityTier.MEDIUM,
        confidence=0.88,
        requires_approval=True,
        understanding="Dịch vụ rò rỉ bộ nhớ",
        proposed_resolution="Khởi động lại dịch vụ sau khi kiểm tra",
        expected_impact="Gián đoạn 5 giây",
        intended_tools=["get_server_metrics"],
    )

    vi_receipt = await agent.telegram_service.notify_and_request_approval(
        alert, policy, rca, fingerprint="fp-1"
    )
    assert vi_receipt.sent_live is True
    assert "CẦN ADMIN PHÊ DUYỆT (HITL)" in vi_receipt.message_text
    assert "✅ Duyệt" in vi_receipt.inline_keyboard[0][0]["text"]
    assert len(sent_payloads) == 2  # Sent to both configured chat IDs

    # Switch to English + pause automated notifications
    agent.apply_runtime_settings(
        {"bot_language": "en", "telegram_notifications_enabled": False}
    )
    paused_receipt = await agent.telegram_service.notify_and_request_approval(
        alert, policy, rca, fingerprint="fp-2"
    )
    assert paused_receipt.sent_live is False
    assert "HITL APPROVAL REQUIRED" in paused_receipt.message_text
    assert "✅ Approve" in paused_receipt.inline_keyboard[0][0]["text"]
    assert len(sent_payloads) == 2  # No live send while paused

    # Explicit test message still delivers even while automated alerts are paused
    test_receipt = await agent.telegram_service.send_test_message("Smoke check")
    assert test_receipt.sent_live is True
    assert "TELEGRAM CONNECTIVITY TEST" in test_receipt.message_text
    assert "Paused" in test_receipt.message_text
    assert len(sent_payloads) == 4

    await mock_http.aclose()


@pytest.mark.asyncio
async def test_ssm_runtime_overrides_loader_parses_both_parameters() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        name = body["Name"]
        if name == "/infrapulse/lab/aiops/runtime-settings":
            return httpx.Response(
                200,
                json={
                    "Parameter": {
                        "Name": name,
                        "Value": json.dumps(
                            {"botLanguage": "en", "dedupCooldownSeconds": 180}
                        ),
                    }
                },
            )
        if name == "/infrapulse/lab/aiops/telegram-admin-chat-id":
            return httpx.Response(
                200,
                json={"Parameter": {"Name": name, "Value": "999888777"}},
            )
        return httpx.Response(400, json={"__type": "ParameterNotFound"})

    mock_http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    settings = _make_settings(
        AWS_ACCESS_KEY_ID="AKIAEXAMPLE",
        AWS_SECRET_ACCESS_KEY="secret-example",
        AIOPS_RUNTIME_SETTINGS_PARAM="/infrapulse/lab/aiops/runtime-settings",
        AIOPS_TELEGRAM_CHAT_ID_PARAM="/infrapulse/lab/aiops/telegram-admin-chat-id",
    )
    overrides = await load_runtime_overrides_from_ssm(settings, http_client=mock_http)
    assert overrides["botLanguage"] == "en"
    assert overrides["dedupCooldownSeconds"] == 180
    assert overrides["telegram_admin_chat_id"] == "999888777"
    await mock_http.aclose()


def test_telegram_card_compacts_verbose_resolution_and_deduplicates_target() -> None:
    agent = SaSaAgent(_make_settings(AIOPS_BOT_LANGUAGE="vi"))
    alert = AlertItem(
        status=AlertStatus.FIRING,
        labels={
            "alertname": "SSLProbeOrReadError",
            "domain": "ssl",
            "server_id": "external-ssl-target",
            "severity": "medium",
        },
    )
    policy = PolicyDecision(
        severity=SeverityTier.MEDIUM,
        strategy=ExecutionStrategy.REQUEST_HITL_APPROVAL,
        requires_human_approval=True,
        allow_automated_execution=False,
        run_readonly_rca=True,
        policy_reason="medium requires approval",
        jev_decision=JevDecisionResponse(
            severity=SeverityTier.MEDIUM,
            confidence=0.62,
            reasoning="ssl probe read errors",
            candidate_action_id="reprobe-ssl-target",
        ),
    )
    verbose_rca = RCAReport(
        summary="Ghi nhận 12 lỗi x509_read_errors nhưng thiếu nhãn endpoint và AMP chưa có series.",
        evidence=["x509_read_errors=12"],
        possible_causes=["DNS timeout"],
        recommended_action_id="reprobe-ssl-target",
        risk_level=SeverityTier.MEDIUM,
        confidence=0.62,
        requires_approval=True,
        understanding="Chưa định danh được external target cụ thể, cần đối chiếu inventory trước khi can thiệp.",
        proposed_resolution=(
            "1) Kiểm tra last_error của 2 external SSL targets trong inventory. "
            "2) Chạy reprobe-ssl-target (timeout 3s) để xác nhận lỗi tạm thời hay lỗi DNS. "
            "3) Bổ sung nhãn endpoint/target_name vào alert rule. "
            "4) Không vượt rào SSRF với IP nội bộ. "
            "5) Kiểm tra firewall TCP 443."
        ),
        expected_impact="Chỉ đọc (read-only), kiểm tra kết nối 3s, không gây gián đoạn dịch vụ.",
        intended_tools=["query_domain_metrics", "get_ssl_target_context", "search_runbook"],
    )

    card = agent.telegram_service._format_telegram_card(
        alert, policy, verbose_rca, "apr-60bd544d39"
    )
    assert "• SSL | external-ssl-target | SSLProbeOrReadError" in card
    assert "external-ssl-target (external-ssl-target)" not in card
    assert "🔍 Tóm tắt:" in card
    assert "🧠 Nguyên nhân:" in card
    assert "🛠️ Giải pháp:\n  1. " in card
    assert "\n  2. " in card
    assert "\n  3. " in card
    assert "+2 bước nữa" in card
    assert "⚡ Tác động:" in card
    assert "🎯 Hành động: reprobe-ssl-target (62%)" in card
    assert "🧰 Tools:" in card
    assert len(card) < 1100

