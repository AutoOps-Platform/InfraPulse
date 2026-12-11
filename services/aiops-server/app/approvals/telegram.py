"""Production Telegram Bot Notification, Human-in-the-Loop (HITL) Approval, & Private VPC Long-Polling.

Supports:
- Strict environment-only administrator chat ID (`TELEGRAM_ADMIN_CHAT_ID`; zero hardcoded IDs).
- Rich incident cards with Inline Keyboard buttons (`[Approve]`, `[Reject]`) for `Medium`
  severity events, urgent read-only RCA escalations for `Critical` events, and execution
  summaries for `Low` allowlisted events.
- Native Telegram Bot API `Update` JSON parsing (`callback_query`) alongside normalized
  `TelegramCallbackPayload` payloads.
- `answerCallbackQuery` acknowledgements so Telegram button spinners clear cleanly.
- Optional outbound long-polling (`getUpdates`) with `start_polling()` / `stop_polling()`
  lifecycle hooks so HITL works inside a private AWS VPC without public webhook ingress.
- Strict callback authentication (`chat_id` & `user_id` verification against configured
  `TELEGRAM_ADMIN_CHAT_ID`), TTL expiration, and idempotency protection.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import time
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from enum import StrEnum
from typing import Any

import httpx
from pydantic import BaseModel, Field, ValidationError

from app.config import AIOpsSettings
from app.predictive.monitor import PredictiveWarning
from app.schemas.alert import AlertItem
from app.schemas.decision import ExecutionStrategy, PolicyDecision, SeverityTier
from app.schemas.rca import RCAReport

logger = logging.getLogger(__name__)


class ApprovalStatus(StrEnum):
    """Lifecycle state of a Human-in-the-Loop approval request."""

    PENDING = "pending"
    APPROVED = "approved"
    REJECTED = "rejected"
    EXPIRED = "expired"
    NOT_REQUIRED = "not_required"


class ApprovalRecord(BaseModel):
    """In-memory record tracking an active HITL approval request."""

    approval_id: str
    incident_fingerprint: str
    server_id: str
    alert_name: str
    severity: SeverityTier
    proposed_action_id: str | None = None
    status: ApprovalStatus = ApprovalStatus.PENDING
    admin_chat_id: str
    decided_by: str | None = None
    decided_at: datetime | None = None
    created_at_monotonic: float = Field(default_factory=time.monotonic, exclude=True)
    ttl_seconds: int = 900


class TelegramDeliveryReceipt(BaseModel):
    """Result of formatting and dispatching a Telegram Bot message."""

    approval_id: str | None = None
    admin_chat_id: str
    bot_configured: bool
    sent_live: bool = False
    approval_status: ApprovalStatus
    message_text: str
    inline_keyboard: list[list[dict[str, str]]] = Field(default_factory=list)
    telegram_message_id: int | None = None
    detail: str = ""


class TelegramCallbackPayload(BaseModel):
    """Normalized payload for testing or receiving Telegram `callback_query` webhooks."""

    callback_id: str = Field(default_factory=lambda: f"cb-{uuid.uuid4().hex[:8]}")
    chat_id: str
    user_id: str
    data: str = Field(description="Format: '<approve|reject>|<approval_id>|<action_id>'")


class TelegramChatMessage(BaseModel):
    """Normalized payload for a native Telegram Bot API `Update.message` text interaction."""

    message_id: int | None = None
    chat_id: str
    user_id: str
    text: str
    command: str | None = None
    query: str = ""


class TelegramChatReply(BaseModel):
    """Result of handling a Telegram Chat message for the authorized administrator."""

    handled: bool = True
    chat_id: str
    user_id: str
    command: str | None = None
    query: str
    reply_text: str
    sent_live: bool = False
    telegram_message_id: int | None = None
    detail: str = ""


def parse_telegram_message(update: dict[str, Any] | TelegramChatMessage) -> TelegramChatMessage | None:
    """Parse a native Telegram Bot API `Update.message` text payload, returning None if not a text message."""
    if isinstance(update, TelegramChatMessage):
        return update
    if not isinstance(update, dict):
        return None

    msg = update.get("message")
    if not isinstance(msg, dict):
        return None

    raw_text = msg.get("text")
    if not isinstance(raw_text, str) or not raw_text.strip():
        return None

    from_obj = msg.get("from") if isinstance(msg.get("from"), dict) else {}
    chat_obj = msg.get("chat") if isinstance(msg.get("chat"), dict) else {}
    user_id = str(from_obj.get("id") if from_obj.get("id") is not None else "").strip()
    chat_id = str(chat_obj.get("id") if chat_obj.get("id") is not None else "").strip()
    if not user_id or not chat_id:
        return None

    raw_msg_id = msg.get("message_id")
    message_id = raw_msg_id if isinstance(raw_msg_id, int) else None

    text = raw_text.strip()
    command: str | None = None
    query = text

    if text.startswith("/"):
        first_token, _, remainder = text.partition(" ")
        base_cmd = first_token.split("@", 1)[0].lower().strip()
        if base_cmd in {"/ask", "/predict", "/runbooks", "/help", "/start"}:
            command = "/help" if base_cmd == "/start" else base_cmd
            query = remainder.strip()

    return TelegramChatMessage(
        message_id=message_id,
        chat_id=chat_id,
        user_id=user_id,
        text=text,
        command=command,
        query=query,
    )


def parse_telegram_update(payload: dict[str, Any] | TelegramCallbackPayload) -> TelegramCallbackPayload:
    """Normalize either a native Telegram Bot API `Update` JSON or a flat `TelegramCallbackPayload`."""
    if isinstance(payload, TelegramCallbackPayload):
        return payload
    if not isinstance(payload, dict):
        raise ValueError("Telegram webhook payload must be a JSON object.")

    # Native Telegram Bot API Update with `callback_query`
    if "callback_query" in payload:
        cbq = payload.get("callback_query")
        if not isinstance(cbq, dict):
            raise ValueError("Invalid Telegram Update: 'callback_query' must be an object.")
        callback_id = str(cbq.get("id") or "").strip()
        from_obj = cbq.get("from") if isinstance(cbq.get("from"), dict) else {}
        message_obj = cbq.get("message") if isinstance(cbq.get("message"), dict) else {}
        chat_obj = message_obj.get("chat") if isinstance(message_obj.get("chat"), dict) else {}
        user_id = str(from_obj.get("id") if from_obj.get("id") is not None else "").strip()
        chat_id = str(chat_obj.get("id") if chat_obj.get("id") is not None else user_id).strip()
        data = str(cbq.get("data") or "").strip()
        if not callback_id or not user_id or not chat_id or not data:
            raise ValueError(
                "Incomplete Telegram callback_query: requires 'id', 'from.id', 'message.chat.id', and 'data'."
            )
        return TelegramCallbackPayload(
            callback_id=callback_id,
            chat_id=chat_id,
            user_id=user_id,
            data=data,
        )

    # Flat TelegramCallbackPayload format
    try:
        return TelegramCallbackPayload.model_validate(payload)
    except ValidationError as exc:
        raise ValueError(
            "Unsupported Telegram payload: expected native 'callback_query' Update or flat callback payload."
        ) from exc


class TelegramHITLService:
    """Manages Telegram notifications, inline HITL approval buttons, callback verification, and polling."""

    def __init__(
        self,
        settings: AIOpsSettings | None = None,
        *,
        http_client: httpx.AsyncClient | None = None,
        approval_ttl_seconds: int | None = None,
    ) -> None:
        self.settings = settings or AIOpsSettings.from_env()
        self._client = http_client
        resolved_ttl = (
            approval_ttl_seconds
            if approval_ttl_seconds is not None
            else int(getattr(self.settings, "TELEGRAM_APPROVAL_TTL_SECONDS", 86400))
        )
        self.approval_ttl_seconds = max(60, resolved_ttl)
        self._approvals: dict[str, ApprovalRecord] = {}
        self._processed_callbacks: set[str] = set()
        self._last_update_id: int = 0
        self._polling_task: asyncio.Task[None] | None = None
        self._stop_event: asyncio.Event | None = None
        self._on_decision: Callable[[ApprovalRecord], Awaitable[tuple[int, dict[str, Any] | None] | None]] | None = None
        self._on_decision_fallback: Callable[[str, str, str], Awaitable[tuple[int, dict[str, Any] | None]]] | None = None
        self._on_chat_message: Callable[[TelegramChatMessage], Awaitable[str]] | None = None

    def set_decision_hooks(
        self,
        *,
        on_decision: Callable[[ApprovalRecord], Awaitable[tuple[int, dict[str, Any] | None] | None]] | None = None,
        on_decision_fallback: Callable[[str, str, str], Awaitable[tuple[int, dict[str, Any] | None]]] | None = None,
    ) -> None:
        """Attach optional async persistence callbacks invoked when admin approves/rejects."""
        self._on_decision = on_decision
        self._on_decision_fallback = on_decision_fallback

    def set_chat_hook(
        self,
        on_chat_message: Callable[[TelegramChatMessage], Awaitable[str]] | None,
    ) -> None:
        """Attach an async handler invoked when the authorized admin sends a Telegram chat message."""
        self._on_chat_message = on_chat_message

    @property
    def admin_chat_ids(self) -> list[str]:
        """Return ordered unique administrator Telegram chat IDs strictly from settings."""
        raw = (self.settings.TELEGRAM_ADMIN_CHAT_ID or "").strip()
        if not raw:
            return []
        seen: set[str] = set()
        result: list[str] = []
        for token in raw.split(","):
            cleaned = token.strip()
            if cleaned and cleaned not in seen:
                seen.add(cleaned)
                result.append(cleaned)
        return result

    @property
    def admin_chat_id(self) -> str:
        """Return primary configured administrator Telegram chat ID strictly from settings."""
        ids = self.admin_chat_ids
        return ids[0] if ids else ""

    @property
    def bot_language(self) -> str:
        raw = str(getattr(self.settings, "AIOPS_BOT_LANGUAGE", "vi") or "vi").strip().lower()
        return "en" if raw == "en" else "vi"

    @property
    def notifications_enabled(self) -> bool:
        return bool(getattr(self.settings, "TELEGRAM_NOTIFICATIONS_ENABLED", True))

    def _is_authorized_actor(self, chat_id: str, user_id: str) -> bool:
        allowed = self.admin_chat_ids
        if not allowed:
            return False
        cid = str(chat_id).strip()
        uid = str(user_id).strip()
        if cid not in allowed:
            return False
        # Group/supergroup IDs are negative; allow members inside an allowlisted admin group,
        # while direct chats strictly require both chat_id and user_id to be allowlisted.
        if cid.startswith("-"):
            return bool(uid)
        return uid in allowed

    @property
    def bot_token(self) -> str:
        return self.settings.TELEGRAM_BOT_TOKEN.get_secret_value().strip()

    @property
    def is_bot_configured(self) -> bool:
        return bool(self.bot_token and self.admin_chat_ids)

    @property
    def is_polling_active(self) -> bool:
        return self._polling_task is not None and not self._polling_task.done()

    def get_approval(self, approval_id: str) -> ApprovalRecord | None:
        return self._approvals.get(approval_id)

    @staticmethod
    def parse_telegram_update(
        payload: dict[str, Any] | TelegramCallbackPayload,
    ) -> TelegramCallbackPayload:
        """Parse native Telegram `Update` JSON or flat `TelegramCallbackPayload`."""
        return parse_telegram_update(payload)

    @staticmethod
    def parse_telegram_message(
        update: dict[str, Any] | TelegramChatMessage,
    ) -> TelegramChatMessage | None:
        """Parse a native Telegram `Update.message` text payload."""
        return parse_telegram_message(update)

    def _build_inline_keyboard(self, approval_id: str, action_id: str | None) -> list[list[dict[str, str]]]:
        slug = action_id or "manual-review"
        is_vi = self.bot_language == "vi"
        return [
            [
                {
                    "text": f"✅ {'Duyệt' if is_vi else 'Approve'} ({slug})",
                    "callback_data": f"approve|{approval_id}|{slug}",
                },
                {
                    "text": "❌ Từ chối" if is_vi else "❌ Reject",
                    "callback_data": f"reject|{approval_id}|none",
                },
            ]
        ]

    @staticmethod
    def _compact_text(text: str, max_chars: int) -> str:
        cleaned = re.sub(r"\s+", " ", (text or "").strip())
        if len(cleaned) <= max_chars:
            return cleaned
        cutoff = cleaned[: max_chars - 1].rsplit(" ", 1)[0].rstrip(" ,;:-")
        return f"{cutoff or cleaned[: max_chars - 1]}…"

    @classmethod
    def _format_resolution_steps(
        cls,
        text: str,
        *,
        is_vi: bool,
        max_steps: int = 3,
        max_step_chars: int = 130,
    ) -> list[str]:
        """Split numbered/bulleted resolution prose into at most 3 crisp mobile-friendly lines."""
        raw = (text or "").strip()
        if not raw:
            return []

        # Split inline numbered lists like "1) ... 2) ... 3) ..." or "1. ... 2. ..."
        parts = re.split(r"(?:^|\s+)(?:\d+[\)\.]\s+|[-•]\s+)", raw)
        steps = [re.sub(r"\s+", " ", p).strip() for p in parts if p and p.strip()]
        if len(steps) <= 1:
            # Fallback: split on newlines if multiline
            nl_steps = [re.sub(r"^(?:\d+[\)\.]|[-•])\s*", "", line).strip() for line in raw.splitlines() if line.strip()]
            steps = nl_steps if len(nl_steps) > 1 else [re.sub(r"\s+", " ", raw)]

        if len(steps) == 1:
            return [f"  1. {cls._compact_text(steps[0], max_step_chars * 2)}"]

        formatted = [
            f"  {idx}. {cls._compact_text(step, max_step_chars)}"
            for idx, step in enumerate(steps[:max_steps], start=1)
        ]
        if len(steps) > max_steps:
            formatted.append(
                f"  … (+{len(steps) - max_steps} bước nữa — xem chi tiết trên Grafana UI)"
                if is_vi
                else f"  … (+{len(steps) - max_steps} more steps — see Grafana UI)"
            )
        return formatted

    def _format_telegram_card(
        self,
        alert: AlertItem,
        policy: PolicyDecision,
        rca: RCAReport | None,
        approval_id: str | None,
        *,
        correlation_group: dict[str, Any] | None = None,
    ) -> str:
        """Format a concise, mobile-scannable operational card for Telegram administrator review."""
        is_vi = self.bot_language == "vi"
        target_label = (
            alert.target_id
            if not alert.server_id
            or alert.target_id == alert.server_id
            or alert.server_id in alert.target_id
            else f"{alert.target_id} ({alert.server_id})"
        )

        if is_vi:
            header = (
                "🚨 [CRITICAL - CẢNH BÁO KHẨN | KHÔNG TỰ ĐỘNG CHẠY]"
                if policy.severity == SeverityTier.CRITICAL
                else "⚠️ [MEDIUM - CẦN ADMIN PHÊ DUYỆT (HITL)]"
                if policy.strategy == ExecutionStrategy.REQUEST_HITL_APPROVAL
                else "✅ [LOW - TÁC VỤ AN TOÀN ĐƯỢC PHÉP]"
            )
            lines = [
                header,
                f"• {alert.domain.upper()} | {target_label} | {alert.alert_name}",
            ]
            if correlation_group:
                suppressed = correlation_group.get("suppressed_count", 0)
                causal_chain = correlation_group.get("causal_chain", "")
                if causal_chain:
                    lines.append(
                        f"• 🔗 Smart Correlation ({suppressed} suppressed): {self._compact_text(str(causal_chain), 140)}"
                    )
            if approval_id:
                lines.append(f"• Mã duyệt: {approval_id}")
            if rca:
                summary_txt = self._compact_text(rca.summary, 220)
                understanding_raw = (rca.understanding or "").strip()
                understanding_txt = self._compact_text(understanding_raw, 220) if understanding_raw else ""
                impact_txt = self._compact_text(rca.expected_impact, 160)
                tools_txt = ", ".join(rca.intended_tools[:5]) if rca.intended_tools else "none"

                lines.append("")
                lines.append(f"🔍 Tóm tắt: {summary_txt}")
                if understanding_txt and understanding_txt.lower() != summary_txt.lower():
                    lines.append(f"🧠 Nguyên nhân: {understanding_txt}")
                step_lines = self._format_resolution_steps(rca.proposed_resolution, is_vi=True)
                if step_lines:
                    lines.append("🛠️ Giải pháp:")
                    lines.extend(step_lines)
                if impact_txt:
                    lines.append(f"⚡ Tác động: {impact_txt}")
                lines.append(
                    f"🎯 Hành động: {rca.recommended_action_id or 'manual-review'} ({int(rca.confidence * 100)}%)"
                )
                lines.append(f"🧰 Tools: {tools_txt}")
            return "\n".join(lines)

        header = (
            "🚨 [CRITICAL - IMMEDIATE ESCALATION | NO AUTO-EXEC]"
            if policy.severity == SeverityTier.CRITICAL
            else "⚠️ [MEDIUM - HITL APPROVAL REQUIRED]"
            if policy.strategy == ExecutionStrategy.REQUEST_HITL_APPROVAL
            else "✅ [LOW - ALLOWLISTED AUTO-EXECUTION]"
        )
        lines = [
            header,
            f"• {alert.domain.upper()} | {target_label} | {alert.alert_name}",
        ]
        if correlation_group:
            suppressed = correlation_group.get("suppressed_count", 0)
            causal_chain = correlation_group.get("causal_chain", "")
            if causal_chain:
                lines.append(
                    f"• 🔗 Smart Correlation ({suppressed} suppressed): {self._compact_text(str(causal_chain), 140)}"
                )
        if approval_id:
            lines.append(f"• Approval ID: {approval_id}")
        if rca:
            summary_txt = self._compact_text(rca.summary, 220)
            understanding_raw = (rca.understanding or "").strip()
            understanding_txt = self._compact_text(understanding_raw, 220) if understanding_raw else ""
            impact_txt = self._compact_text(rca.expected_impact, 160)
            tools_txt = ", ".join(rca.intended_tools[:5]) if rca.intended_tools else "none"

            lines.append("")
            lines.append(f"🔍 Summary: {summary_txt}")
            if understanding_txt and understanding_txt.lower() != summary_txt.lower():
                lines.append(f"🧠 Understanding: {understanding_txt}")
            step_lines = self._format_resolution_steps(rca.proposed_resolution, is_vi=False)
            if step_lines:
                lines.append("🛠️ Resolution:")
                lines.extend(step_lines)
            if impact_txt:
                lines.append(f"⚡ Impact: {impact_txt}")
            lines.append(
                f"🎯 Action: {rca.recommended_action_id or 'manual-review'} ({int(rca.confidence * 100)}%)"
            )
            lines.append(f"🧰 Tools: {tools_txt}")
        return "\n".join(lines)

    async def _send_to_admin_chats(
        self,
        message_text: str,
        *,
        inline_keyboard: list[list[dict[str, str]]] | None = None,
    ) -> tuple[bool, int | None, str]:
        """Deliver a Telegram message to all configured admin chat IDs."""
        chat_ids = self.admin_chat_ids
        url = f"https://api.telegram.org/bot{self.bot_token}/sendMessage"
        owns_client = self._client is None
        client = self._client or httpx.AsyncClient(timeout=10.0)
        first_msg_id: int | None = None
        delivered = 0
        errors: list[str] = []
        try:
            for chat_id in chat_ids:
                payload: dict[str, Any] = {
                    "chat_id": chat_id,
                    "text": message_text[:4000],
                }
                if inline_keyboard:
                    payload["reply_markup"] = {"inline_keyboard": inline_keyboard}
                try:
                    resp = await client.post(url, json=payload)
                    if resp.status_code == 200:
                        body = resp.json()
                        msg_id = (body.get("result") or {}).get("message_id")
                        if first_msg_id is None and isinstance(msg_id, int):
                            first_msg_id = msg_id
                        delivered += 1
                    else:
                        errors.append(f"chat {chat_id}: HTTP {resp.status_code}")
                except httpx.HTTPError as exc:
                    errors.append(f"chat {chat_id}: {exc}")
        finally:
            if owns_client:
                await client.aclose()

        if delivered > 0:
            if errors:
                return (
                    True,
                    first_msg_id,
                    f"Delivered to {delivered}/{len(chat_ids)} Telegram chat(s); partial errors: {'; '.join(errors)}.",
                )
            return True, first_msg_id, f"Delivered live to {delivered} Telegram chat(s)."
        return False, None, "; ".join(errors) if errors else "No Telegram chat IDs configured."

    async def notify_and_request_approval(
        self,
        alert: AlertItem,
        policy: PolicyDecision,
        rca: RCAReport | None,
        *,
        fingerprint: str,
        correlation_group: dict[str, Any] | None = None,
    ) -> TelegramDeliveryReceipt:
        """Create an approval record (when required) and dispatch the Telegram notification."""
        needs_buttons = policy.strategy == ExecutionStrategy.REQUEST_HITL_APPROVAL
        approval_id: str | None = None
        inline_keyboard: list[list[dict[str, str]]] = []
        status = (
            ApprovalStatus.PENDING
            if needs_buttons
            else ApprovalStatus.NOT_REQUIRED
        )

        action_slug = (
            (rca.recommended_action_id if rca else None)
            or policy.approved_action_id
            or policy.jev_decision.candidate_action_id
        )

        if needs_buttons:
            approval_id = f"apr-{uuid.uuid4().hex[:10]}"
            record = ApprovalRecord(
                approval_id=approval_id,
                incident_fingerprint=fingerprint,
                server_id=alert.server_id,
                alert_name=alert.alert_name,
                severity=policy.severity,
                proposed_action_id=action_slug,
                status=ApprovalStatus.PENDING,
                admin_chat_id=self.admin_chat_id,
                ttl_seconds=self.approval_ttl_seconds,
            )
            self._approvals[approval_id] = record
            inline_keyboard = self._build_inline_keyboard(approval_id, action_slug)

        message_text = self._format_telegram_card(
            alert,
            policy,
            rca,
            approval_id,
            correlation_group=correlation_group,
        )

        if not self.notifications_enabled:
            return TelegramDeliveryReceipt(
                approval_id=approval_id,
                admin_chat_id=self.admin_chat_id,
                bot_configured=self.is_bot_configured,
                sent_live=False,
                approval_status=status,
                message_text=message_text,
                inline_keyboard=inline_keyboard,
                detail="Telegram notifications are paused in runtime settings.",
            )

        if not self.is_bot_configured:
            if not self.admin_chat_id:
                detail = (
                    "Telegram HITL is not configured "
                    "(set TELEGRAM_ADMIN_CHAT_ID and TELEGRAM_BOT_TOKEN in environment)."
                )
            else:
                detail = (
                    "Prepared for configured Telegram admin chat "
                    "(set TELEGRAM_BOT_TOKEN in environment to enable live Telegram API delivery)."
                )
            return TelegramDeliveryReceipt(
                approval_id=approval_id,
                admin_chat_id=self.admin_chat_id,
                bot_configured=False,
                sent_live=False,
                approval_status=status,
                message_text=message_text,
                inline_keyboard=inline_keyboard,
                detail=detail,
            )

        sent_live, msg_id, detail = await self._send_to_admin_chats(
            message_text,
            inline_keyboard=inline_keyboard or None,
        )
        return TelegramDeliveryReceipt(
            approval_id=approval_id,
            admin_chat_id=self.admin_chat_id,
            bot_configured=True,
            sent_live=sent_live,
            approval_status=status,
            message_text=message_text,
            inline_keyboard=inline_keyboard,
            telegram_message_id=msg_id,
            detail=detail,
        )

    async def notify_resolved(
        self,
        alert: AlertItem,
        *,
        fingerprint: str,
    ) -> TelegramDeliveryReceipt:
        """Send a `🟢 [RESOLVED]` notification to Telegram when a firing alert clears."""
        is_vi = self.bot_language == "vi"
        now_str = datetime.now(UTC).strftime("%Y-%m-%d %H:%M:%S UTC")
        if is_vi:
            lines = [
                "🟢 [RESOLVED - INCIDENT CLEARED] • Sự cố đã phục hồi",
                f"• Miền: {alert.domain.upper()} | Đối tượng: {alert.target_id}",
                f"• Máy chủ: {alert.server_id}",
                f"• Cảnh báo: {alert.alert_name}",
                f"• Fingerprint: {fingerprint}",
                f"• Thời điểm phục hồi: {now_str}",
            ]
        else:
            lines = [
                "🟢 [RESOLVED - INCIDENT CLEARED]",
                f"• Domain: {alert.domain.upper()} | Target: {alert.target_id}",
                f"• Server: {alert.server_id}",
                f"• Alert: {alert.alert_name}",
                f"• Fingerprint: {fingerprint}",
                f"• Resolved at: {now_str}",
            ]
        summary = alert.annotations.get("summary") or alert.annotations.get("description")
        if summary:
            lines.append(f"• {'Tóm tắt' if is_vi else 'Summary'}: {summary}")
        message_text = "\n".join(lines)

        if not self.notifications_enabled:
            return TelegramDeliveryReceipt(
                approval_id=None,
                admin_chat_id=self.admin_chat_id,
                bot_configured=self.is_bot_configured,
                sent_live=False,
                approval_status=ApprovalStatus.NOT_REQUIRED,
                message_text=message_text,
                detail="Telegram notifications are paused in runtime settings.",
            )

        if not self.is_bot_configured:
            return TelegramDeliveryReceipt(
                approval_id=None,
                admin_chat_id=self.admin_chat_id,
                bot_configured=False,
                sent_live=False,
                approval_status=ApprovalStatus.NOT_REQUIRED,
                message_text=message_text,
                detail="Telegram bot not configured; resolved notification prepared offline.",
            )

        sent_live, msg_id, detail = await self._send_to_admin_chats(message_text)
        return TelegramDeliveryReceipt(
            approval_id=None,
            admin_chat_id=self.admin_chat_id,
            bot_configured=True,
            sent_live=sent_live,
            approval_status=ApprovalStatus.NOT_REQUIRED,
            message_text=message_text,
            telegram_message_id=msg_id,
            detail=detail,
        )

    async def notify_predictive_warning(
        self,
        warning: PredictiveWarning,
    ) -> TelegramDeliveryReceipt:
        """Send a `🔮 [PREDICTIVE EARLY WARNING]` Telegram alert for exhaustion forecasts or spikes."""
        is_vi = self.bot_language == "vi"
        if is_vi:
            lines = [
                f"🔮 [PREDICTIVE EARLY WARNING - {warning.severity.value.upper()}] • Cảnh báo sớm",
                f"• Máy chủ: {warning.server_id} | Miền: {warning.domain.upper()}",
                f"• Chỉ số: {warning.metric} | Loại: {warning.forecast_type.upper()}",
                f"• Hiện tại: {warning.current_value:.2f} | Ngưỡng: {warning.threshold:.2f}",
            ]
            if warning.forecast_type == "exhaustion":
                if warning.eta_hours is not None:
                    lines.append(f"• Dự kiến chạm ngưỡng (ETA): ~{warning.eta_hours:.1f}h")
                if warning.slope_per_hour is not None:
                    r2_note = f" (R²={warning.r_squared:.2f})" if warning.r_squared is not None else ""
                    lines.append(f"• Tốc độ tăng: +{warning.slope_per_hour:.2f}/h{r2_note}")
            else:
                if warning.z_score is not None:
                    lines.append(f"• Z-Score: {warning.z_score:.2f}")
                if warning.baseline_mean is not None:
                    lines.append(f"• Mức nền trung bình theo giờ: {warning.baseline_mean:.2f}")
            lines.append(f"• Hành động khuyến nghị: {warning.recommended_action_id or 'manual-review'}")
            lines.append(f"• Chi tiết: {warning.message}")
        else:
            lines = [
                f"🔮 [PREDICTIVE EARLY WARNING - {warning.severity.value.upper()}]",
                f"• Server: {warning.server_id} | Domain: {warning.domain.upper()}",
                f"• Metric: {warning.metric} | Type: {warning.forecast_type.upper()}",
                f"• Current: {warning.current_value:.2f} | Threshold: {warning.threshold:.2f}",
            ]
            if warning.forecast_type == "exhaustion":
                if warning.eta_hours is not None:
                    lines.append(f"• Projected ETA: ~{warning.eta_hours:.1f}h")
                if warning.slope_per_hour is not None:
                    r2_note = f" (R²={warning.r_squared:.2f})" if warning.r_squared is not None else ""
                    lines.append(f"• Growth Rate: +{warning.slope_per_hour:.2f}/h{r2_note}")
            else:
                if warning.z_score is not None:
                    lines.append(f"• Z-Score: {warning.z_score:.2f}")
                if warning.baseline_mean is not None:
                    lines.append(f"• Hourly Baseline: {warning.baseline_mean:.2f}")
            lines.append(f"• Recommended Action: {warning.recommended_action_id or 'manual-review'}")
            lines.append(f"• Detail: {warning.message}")
        message_text = "\n".join(lines)

        if not self.notifications_enabled:
            return TelegramDeliveryReceipt(
                approval_id=None,
                admin_chat_id=self.admin_chat_id,
                bot_configured=self.is_bot_configured,
                sent_live=False,
                approval_status=ApprovalStatus.NOT_REQUIRED,
                message_text=message_text,
                detail="Telegram notifications are paused in runtime settings.",
            )

        if not self.is_bot_configured:
            return TelegramDeliveryReceipt(
                approval_id=None,
                admin_chat_id=self.admin_chat_id,
                bot_configured=False,
                sent_live=False,
                approval_status=ApprovalStatus.NOT_REQUIRED,
                message_text=message_text,
                detail="Telegram bot not configured; predictive warning prepared offline.",
            )

        sent_live, msg_id, detail = await self._send_to_admin_chats(message_text)
        return TelegramDeliveryReceipt(
            approval_id=None,
            admin_chat_id=self.admin_chat_id,
            bot_configured=True,
            sent_live=sent_live,
            approval_status=ApprovalStatus.NOT_REQUIRED,
            message_text=message_text,
            telegram_message_id=msg_id,
            detail=detail,
        )

    async def send_test_message(self, custom_message: str | None = None) -> TelegramDeliveryReceipt:
        """Send an explicit connectivity test message to all configured admin Telegram chat IDs."""
        is_vi = self.bot_language == "vi"
        now_str = datetime.now(UTC).strftime("%Y-%m-%d %H:%M:%S UTC")
        clean_custom = (custom_message or "").strip()[:500]
        if is_vi:
            lines = [
                "✅ [INFRAPULSE - KIỂM TRA KẾT NỐI TELEGRAM]",
                f"• Trợ lý: {self.settings.AIOPS_AGENT_NAME}",
                f"• Ngôn ngữ bot: Tiếng Việt (vi)",
                f"• Thông báo tự động: {'Đang bật' if self.notifications_enabled else 'Đang tạm tắt'}",
                f"• AI Provider: {self.settings.AIOPS_DEFAULT_PROVIDER} ({self.settings.DEEPSEEK_MODEL if self.settings.AIOPS_DEFAULT_PROVIDER == 'deepseek' else self.settings.GEMINI_MODEL})",
                f"• Thời gian: {now_str}",
            ]
            if clean_custom:
                lines.append(f"• Ghi chú: {clean_custom}")
        else:
            lines = [
                "✅ [INFRAPULSE - TELEGRAM CONNECTIVITY TEST]",
                f"• Agent: {self.settings.AIOPS_AGENT_NAME}",
                f"• Bot Language: English (en)",
                f"• Automated Alerts: {'Enabled' if self.notifications_enabled else 'Paused'}",
                f"• AI Provider: {self.settings.AIOPS_DEFAULT_PROVIDER} ({self.settings.DEEPSEEK_MODEL if self.settings.AIOPS_DEFAULT_PROVIDER == 'deepseek' else self.settings.GEMINI_MODEL})",
                f"• Timestamp: {now_str}",
            ]
            if clean_custom:
                lines.append(f"• Note: {clean_custom}")
        message_text = "\n".join(lines)

        if not self.is_bot_configured:
            return TelegramDeliveryReceipt(
                approval_id=None,
                admin_chat_id=self.admin_chat_id,
                bot_configured=False,
                sent_live=False,
                approval_status=ApprovalStatus.NOT_REQUIRED,
                message_text=message_text,
                detail="Telegram bot token or admin chat ID is not configured.",
            )

        sent_live, msg_id, detail = await self._send_to_admin_chats(message_text)
        return TelegramDeliveryReceipt(
            approval_id=None,
            admin_chat_id=self.admin_chat_id,
            bot_configured=True,
            sent_live=sent_live,
            approval_status=ApprovalStatus.NOT_REQUIRED,
            message_text=message_text,
            telegram_message_id=msg_id,
            detail=detail,
        )

    def _format_help_message(self) -> str:
        if self.bot_language == "en":
            return (
                "🤖 SaSa AI Assistant — InfraPulse SRE Chat\n"
                "Supported commands:\n"
                "• Send any SRE question directly (e.g. \"Which VM used the most RAM over the last 24h?\")\n"
                "• /ask <question> — Query live AMP metrics, VMs, containers, SSL & incidents\n"
                "• /predict — Run 24h resource exhaustion & anomaly forecast scan\n"
                "• /runbooks [keyword] — Search SRE runbooks (Prechecks / Postchecks / Rollback)\n"
                "• /help — Show this help message"
            )
        return (
            "🤖 SaSa AI Assistant — InfraPulse SRE Chat\n"
            "Các lệnh hỗ trợ:\n"
            "• Gửi câu hỏi trực tiếp (VD: \"VM nào đang tốn RAM nhất 24h qua?\")\n"
            "• /ask <câu hỏi> — Hỏi SaSa AI về RAM, CPU, Disk, Container, SSL\n"
            "• /predict — Quét dự báo cạn kiệt tài nguyên & spike bất thường 24h\n"
            "• /runbooks [từ khóa] — Tra cứu nhanh Runbook SRE (Prechecks / Postchecks / Rollback)\n"
            "• /help — Hiển thị hướng dẫn này"
        )

    async def process_chat_message(
        self,
        update_or_message: dict[str, Any] | TelegramChatMessage,
    ) -> TelegramChatReply:
        """Authorize and answer a Telegram text chat message from the configured admin chat."""
        chat_msg = self.parse_telegram_message(update_or_message)
        if chat_msg is None:
            raise ValueError("Telegram update does not contain a valid text message.")

        if not self.admin_chat_ids:
            raise PermissionError("TELEGRAM_ADMIN_CHAT_ID is not configured.")

        if not self._is_authorized_actor(chat_msg.chat_id, chat_msg.user_id):
            raise PermissionError(
                "Unauthorized Telegram actor for configured TELEGRAM_ADMIN_CHAT_ID."
            )

        if chat_msg.command == "/help":
            reply_text = self._format_help_message()
        elif chat_msg.command == "/ask" and not chat_msg.query:
            reply_text = (
                "Please enter a question after /ask, e.g.:\n/ask Which VM used the most RAM in the last 24h?"
                if self.bot_language == "en"
                else "Vui lòng nhập câu hỏi sau lệnh /ask, ví dụ:\n/ask VM nào đang tốn RAM nhất 24h qua?"
            )
        elif self._on_chat_message is not None:
            reply_text = await self._on_chat_message(chat_msg)
        else:
            reply_text = (
                "SaSa AI Chat hook is not attached on this instance. "
                "Please verify SaSaAgent initialization."
            )

        reply_text = (reply_text or "").strip()[:4000]

        if not self.is_bot_configured:
            return TelegramChatReply(
                handled=True,
                chat_id=chat_msg.chat_id,
                user_id=chat_msg.user_id,
                command=chat_msg.command,
                query=chat_msg.query or chat_msg.text,
                reply_text=reply_text,
                sent_live=False,
                detail="Telegram bot not configured; chat reply prepared offline.",
            )

        url = f"https://api.telegram.org/bot{self.bot_token}/sendMessage"
        payload: dict[str, Any] = {
            "chat_id": str(chat_msg.chat_id).strip() or self.admin_chat_id,
            "text": reply_text,
        }
        if chat_msg.message_id is not None:
            payload["reply_to_message_id"] = chat_msg.message_id

        owns_client = self._client is None
        client = self._client or httpx.AsyncClient(timeout=10.0)
        try:
            resp = await client.post(url, json=payload)
            if resp.status_code == 200:
                body = resp.json()
                msg_id = (body.get("result") or {}).get("message_id")
                return TelegramChatReply(
                    handled=True,
                    chat_id=chat_msg.chat_id,
                    user_id=chat_msg.user_id,
                    command=chat_msg.command,
                    query=chat_msg.query or chat_msg.text,
                    reply_text=reply_text,
                    sent_live=True,
                    telegram_message_id=msg_id,
                    detail="Delivered live chat reply to Telegram Bot API.",
                )
            return TelegramChatReply(
                handled=True,
                chat_id=chat_msg.chat_id,
                user_id=chat_msg.user_id,
                command=chat_msg.command,
                query=chat_msg.query or chat_msg.text,
                reply_text=reply_text,
                sent_live=False,
                detail=f"Telegram API returned HTTP {resp.status_code}.",
            )
        except httpx.HTTPError as exc:
            return TelegramChatReply(
                handled=True,
                chat_id=chat_msg.chat_id,
                user_id=chat_msg.user_id,
                command=chat_msg.command,
                query=chat_msg.query or chat_msg.text,
                reply_text=reply_text,
                sent_live=False,
                detail=f"Telegram transport error: {exc}",
            )
        finally:
            if owns_client:
                await client.aclose()

    def _format_decision_note(
        self,
        *,
        decision: str,
        approval_id: str,
        alert_name: str | None = None,
        server_id: str | None = None,
        action_id: str | None = None,
        db_incident: dict[str, Any] | None = None,
    ) -> str:
        is_vi = self.bot_language == "vi"
        approved = decision.lower() == "approved"
        icon = "✅" if approved else "❌"
        header = (
            f"{icon} Đã lưu quyết định {decision.upper()} vào database."
            if is_vi
            else f"{icon} Decision recorded: {decision.upper()}."
        )
        lines = [header, f"• {'Mã duyệt' if is_vi else 'Approval ID'}: {approval_id}"]
        resolved_alert = alert_name or (db_incident.get("alertName") if isinstance(db_incident, dict) else None)
        resolved_server = server_id or (db_incident.get("serverId") if isinstance(db_incident, dict) else None)
        resolved_action = action_id or (db_incident.get("recommendedActionId") if isinstance(db_incident, dict) else None)
        if resolved_alert:
            lines.append(
                f"• {'Cảnh báo' if is_vi else 'Alert'}: {resolved_alert}"
                + (f" ({resolved_server})" if resolved_server else "")
            )
        if resolved_action:
            lines.append(f"• {'Hành động' if is_vi else 'Action'}: {resolved_action}")

        if approved and isinstance(db_incident, dict):
            rem_status = str(db_incident.get("remediationStatus") or "").strip().lower()
            rem_cmd = str(db_incident.get("remediationCommandId") or "").strip()
            rem_out = str(db_incident.get("remediationOutput") or "").strip()
            if rem_status:
                status_map_vi = {
                    "succeeded": "🚀 Thực thi thành công",
                    "dispatched": "⏳ Đã gửi lệnh AWS SSM (đang chạy)",
                    "failed": "⚠️ Thực thi thất bại",
                    "skipped": "ℹ️ Không chạy tự động",
                }
                status_map_en = {
                    "succeeded": "🚀 Execution succeeded",
                    "dispatched": "⏳ Dispatched via AWS SSM (in progress)",
                    "failed": "⚠️ Execution failed",
                    "skipped": "ℹ️ Skipped (manual action)",
                }
                label = (status_map_vi if is_vi else status_map_en).get(rem_status, rem_status)
                lines.append(f"• {'Kết quả xử lý' if is_vi else 'Remediation'}: {label}")
            if rem_cmd:
                lines.append(f"• SSM Command ID: {rem_cmd}")
            if rem_out:
                lines.append(f"• {'Chi tiết' if is_vi else 'Output'}: {self._compact_text(rem_out, 360)}")
        return "\n".join(lines)

    async def _send_chat_note(self, text: str, chat_id: str | None = None) -> None:
        """Send a short non-fatal confirmation message to the configured admin chat."""
        if not self.is_bot_configured:
            return
        url = f"https://api.telegram.org/bot{self.bot_token}/sendMessage"
        owns_client = self._client is None
        client = self._client or httpx.AsyncClient(timeout=10.0)
        target_chat = (chat_id or "").strip() or self.admin_chat_id
        try:
            await client.post(url, json={"chat_id": target_chat, "text": text[:1500]})
        except httpx.HTTPError:
            pass
        finally:
            if owns_client:
                await client.aclose()

    def process_callback(
        self,
        callback: TelegramCallbackPayload | dict[str, Any],
        *,
        now: float | None = None,
    ) -> ApprovalRecord:
        """Verify configured admin identity, TTL, and idempotency for a Telegram button click."""
        normalized = self.parse_telegram_update(callback)
        if not self.admin_chat_ids:
            raise PermissionError("TELEGRAM_ADMIN_CHAT_ID is not configured.")

        if not self._is_authorized_actor(normalized.chat_id, normalized.user_id):
            raise PermissionError(
                "Unauthorized Telegram actor for configured TELEGRAM_ADMIN_CHAT_ID."
            )

        if normalized.callback_id in self._processed_callbacks:
            raise ValueError(f"Duplicate callback_id '{normalized.callback_id}' already processed.")

        parts = normalized.data.split("|")
        if len(parts) < 2 or parts[0] not in {"approve", "reject"}:
            raise ValueError(
                "Invalid callback data format; expected '<approve|reject>|<approval_id>|<action_id>'."
            )

        decision_verb, approval_id = parts[0], parts[1]
        record = self._approvals.get(approval_id)
        if record is None:
            raise KeyError(f"Approval request '{approval_id}' not found.")

        if record.status != ApprovalStatus.PENDING:
            raise ValueError(
                f"Approval '{approval_id}' is already finalized with status '{record.status.value}'."
            )

        current = time.monotonic() if now is None else now
        if (current - record.created_at_monotonic) > record.ttl_seconds:
            record.status = ApprovalStatus.EXPIRED
            raise ValueError(f"Approval request '{approval_id}' has expired.")

        self._processed_callbacks.add(normalized.callback_id)
        record.status = (
            ApprovalStatus.APPROVED if decision_verb == "approve" else ApprovalStatus.REJECTED
        )
        record.decided_by = str(normalized.user_id).strip()
        record.decided_at = datetime.now(UTC)
        return record

    async def answer_callback_query(self, callback_id: str, text: str) -> bool:
        """Acknowledge a Telegram inline button click via `answerCallbackQuery`."""
        clean_id = (callback_id or "").strip()
        if not self.is_bot_configured or not clean_id:
            return False

        url = f"https://api.telegram.org/bot{self.bot_token}/answerCallbackQuery"
        payload = {
            "callback_query_id": clean_id,
            "text": text[:200],
        }
        owns_client = self._client is None
        client = self._client or httpx.AsyncClient(timeout=10.0)
        try:
            resp = await client.post(url, json=payload)
            if resp.status_code != 200:
                return False
            body = resp.json()
            return bool(body.get("ok", True))
        except (httpx.HTTPError, ValueError):
            return False
        finally:
            if owns_client:
                await client.aclose()

    async def delete_webhook(self, *, drop_pending_updates: bool = False) -> bool:
        """Delete any stale Telegram webhook so `getUpdates` long-polling does not hit HTTP 409."""
        if not self.is_bot_configured:
            return False
        url = f"https://api.telegram.org/bot{self.bot_token}/deleteWebhook"
        owns_client = self._client is None
        client = self._client or httpx.AsyncClient(timeout=10.0)
        try:
            resp = await client.post(url, json={"drop_pending_updates": drop_pending_updates})
            if resp.status_code == 200:
                body = resp.json()
                ok = bool(body.get("ok", False))
                if ok:
                    logger.info(
                        "Cleared Telegram webhook before polling (drop_pending_updates=%s).",
                        drop_pending_updates,
                    )
                return ok
            return False
        except (httpx.HTTPError, ValueError):
            return False
        finally:
            if owns_client:
                await client.aclose()

    async def poll_updates_once(self) -> list[ApprovalRecord]:
        """Fetch pending Telegram updates via `getUpdates` and process HITL callback queries."""
        if not self.is_bot_configured:
            return []

        url = f"https://api.telegram.org/bot{self.bot_token}/getUpdates"
        params = {
            "offset": self._last_update_id + 1,
            "timeout": 0,
        }
        owns_client = self._client is None
        client = self._client or httpx.AsyncClient(timeout=15.0)
        try:
            resp = await client.get(url, params=params)
            if resp.status_code == 409:
                logger.warning(
                    "Telegram getUpdates returned 409 Conflict (stale webhook active); clearing webhook."
                )
                await self.delete_webhook(drop_pending_updates=False)
                return []
            if resp.status_code != 200:
                logger.warning("Telegram getUpdates returned HTTP %s.", resp.status_code)
                return []
            body = resp.json()
        except (httpx.HTTPError, ValueError):
            return []
        finally:
            if owns_client:
                await client.aclose()

        updates = body.get("result")
        if not isinstance(updates, list):
            return []

        processed: list[ApprovalRecord] = []
        for update in updates:
            if not isinstance(update, dict):
                continue
            raw_uid = update.get("update_id")
            if isinstance(raw_uid, int):
                self._last_update_id = max(self._last_update_id, raw_uid)
            if "message" in update and "callback_query" not in update:
                chat_msg = self.parse_telegram_message(update)
                if chat_msg is not None:
                    try:
                        await self.process_chat_message(chat_msg)
                    except PermissionError:
                        logger.warning(
                            "Ignored unauthorized Telegram chat message from chat_id=%s user_id=%s.",
                            chat_msg.chat_id,
                            chat_msg.user_id,
                        )
                    except Exception as exc:
                        logger.warning("Failed to handle Telegram chat message: %s", exc)
                continue
            if "callback_query" not in update:
                continue
            try:
                cb_payload = self.parse_telegram_update(update)
            except ValueError as exc:
                logger.warning("Skipping malformed Telegram callback_query update: %s", exc)
                continue
            try:
                record = self.process_callback(cb_payload)
                processed.append(record)
                db_incident: dict[str, Any] | None = None
                if self._on_decision is not None:
                    hook_res = await self._on_decision(record)
                    if isinstance(hook_res, tuple) and len(hook_res) == 2 and isinstance(hook_res[1], dict):
                        db_incident = hook_res[1]
                await self.answer_callback_query(
                    cb_payload.callback_id,
                    f"Recorded: {record.status.value.upper()} ({record.approval_id})",
                )
                await self._send_chat_note(
                    self._format_decision_note(
                        decision=record.status.value,
                        approval_id=record.approval_id,
                        alert_name=record.alert_name,
                        server_id=record.server_id,
                        action_id=record.proposed_action_id,
                        db_incident=db_incident,
                    ),
                    chat_id=cb_payload.chat_id,
                )
            except KeyError as exc:
                handled_fallback = False
                if self._on_decision_fallback is not None:
                    parts = cb_payload.data.split("|")
                    if (
                        len(parts) >= 2
                        and parts[0] in {"approve", "reject"}
                        and self._is_authorized_actor(cb_payload.chat_id, cb_payload.user_id)
                        and cb_payload.callback_id not in self._processed_callbacks
                    ):
                        decision_str = "approved" if parts[0] == "approve" else "rejected"
                        approval_id = parts[1]
                        status_code, db_incident = await self._on_decision_fallback(
                            approval_id,
                            decision_str,
                            f"telegram:{cb_payload.user_id}",
                        )
                        if status_code == 200:
                            self._processed_callbacks.add(cb_payload.callback_id)
                            handled_fallback = True
                            await self.answer_callback_query(
                                cb_payload.callback_id,
                                f"Recorded in DB: {decision_str.upper()} ({approval_id})",
                            )
                            await self._send_chat_note(
                                self._format_decision_note(
                                    decision=decision_str,
                                    approval_id=approval_id,
                                    db_incident=db_incident,
                                ),
                                chat_id=cb_payload.chat_id,
                            )
                        elif status_code == 409:
                            handled_fallback = True
                            await self.answer_callback_query(
                                cb_payload.callback_id,
                                f"Already finalized in DB ({approval_id})",
                            )
                if not handled_fallback:
                    await self.answer_callback_query(
                        cb_payload.callback_id,
                        f"Unable to process decision: {exc}",
                    )
            except (PermissionError, ValueError) as exc:
                await self.answer_callback_query(
                    cb_payload.callback_id,
                    f"Unable to process decision: {exc}",
                )
        return processed

    async def _polling_loop(self) -> None:
        """Background long-polling loop for private VPC deployments without public webhook ingress."""
        interval = max(0.2, float(getattr(self.settings, "TELEGRAM_POLL_INTERVAL_SECONDS", 2.0)))
        while self._stop_event is not None and not self._stop_event.is_set():
            try:
                await self.poll_updates_once()
            except Exception as exc:  # pragma: no cover - defensive runtime guard
                logger.warning("Telegram polling iteration failed: %s", exc)
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._stop_event.wait(), timeout=interval)

    async def start_polling(self) -> bool:
        """Start background Telegram `getUpdates` polling when enabled and configured."""
        polling_enabled = bool(getattr(self.settings, "TELEGRAM_POLLING_ENABLED", False))
        if not polling_enabled or not self.is_bot_configured:
            return False
        if self.is_polling_active:
            return True
        # Clear any stale webhook (e.g. old dev ngrok tunnel) without dropping queued clicks.
        await self.delete_webhook(drop_pending_updates=False)
        self._stop_event = asyncio.Event()
        self._polling_task = asyncio.create_task(
            self._polling_loop(),
            name="telegram-hitl-poller",
        )
        return True

    async def stop_polling(self) -> None:
        """Gracefully stop background Telegram polling task."""
        if self._stop_event is not None:
            self._stop_event.set()
        if self._polling_task is not None:
            self._polling_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._polling_task
            self._polling_task = None
        self._stop_event = None
