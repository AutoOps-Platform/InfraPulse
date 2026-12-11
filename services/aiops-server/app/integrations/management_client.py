"""Async HTTP client persisting SaSa AI incidents and HITL decisions to Management Backend (Neon DB)."""

from __future__ import annotations

import logging
from typing import Any
from urllib.parse import quote

import httpx

from app.config import AIOpsSettings
from app.schemas.alert import AlertItem
from app.schemas.decision import PolicyDecision
from app.schemas.rca import RCAReport

logger = logging.getLogger(__name__)


class ManagementIncidentClient:
    """Non-blocking persistence adapter syncing AIOps incidents & approvals to management-backend."""

    def __init__(
        self,
        settings: AIOpsSettings | None = None,
        *,
        base_url: str | None = None,
        token: str | None = None,
        timeout_seconds: float | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self.settings = settings or AIOpsSettings.from_env()
        resolved_base = (
            base_url
            if base_url is not None
            else (self.settings.MANAGEMENT_API_BASE_URL or "")
        )
        self.base_url = resolved_base.strip().rstrip("/")
        resolved_token = (
            token
            if token is not None
            else (
                self.settings.MANAGEMENT_API_TOKEN.get_secret_value().strip()
                or self.settings.AIOPS_INTERNAL_API_KEY.get_secret_value().strip()
            )
        )
        self._token = resolved_token.strip()
        self.timeout_seconds = float(
            timeout_seconds
            if timeout_seconds is not None
            else getattr(self.settings, "MANAGEMENT_API_TIMEOUT_SECONDS", 5.0)
        )
        self._client = http_client

    @property
    def is_configured(self) -> bool:
        return bool(self.base_url and self._token)

    def _headers(self) -> dict[str, str]:
        return {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Authorization": f"Bearer {self._token}",
        }

    async def record_incident(
        self,
        *,
        alert: AlertItem,
        policy: PolicyDecision,
        rca: RCAReport | None,
        fingerprint: str,
        correlation_id: str,
        mcp_tools: list[str],
        telegram_receipt: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        """Persist an analyzed incident and optional pending HITL approval to management-backend."""
        if not self.is_configured:
            return None

        tr = telegram_receipt or {}
        payload: dict[str, Any] = {
            "fingerprint": fingerprint[:128],
            "correlationId": correlation_id[:128],
            "alertName": alert.alert_name[:128],
            "domain": alert.domain[:32],
            "targetId": alert.target_id[:255],
            "serverId": alert.server_id[:128],
            "severity": policy.severity.value,
            "alertStatus": alert.status.value,
            "strategy": policy.strategy.value[:64],
            "summary": ((rca.summary if rca else None) or f"{alert.alert_name} on {alert.target_id}")[:4000],
            "understanding": (rca.understanding[:8000] if rca and rca.understanding else None),
            "proposedResolution": (rca.proposed_resolution[:8000] if rca and rca.proposed_resolution else None),
            "expectedImpact": (rca.expected_impact[:4000] if rca and rca.expected_impact else None),
            "recommendedActionId": (
                (rca.recommended_action_id if rca else None)
                or policy.approved_action_id
                or policy.jev_decision.candidate_action_id
            ),
            "evidence": (rca.evidence[:32] if rca else []),
            "possibleCauses": (rca.possible_causes[:16] if rca else []),
            "mcpTools": mcp_tools[:16],
            "llmProvider": (rca.provider_name if rca else "none")[:32],
            "llmModel": (rca.model_name if rca else "none")[:128],
            "confidence": float(rca.confidence if rca else policy.jev_decision.confidence),
            "approvalId": tr.get("approval_id"),
            "approvalStatus": tr.get("approval_status") or "not_required",
            "telegramMessageId": tr.get("telegram_message_id"),
        }

        url = f"{self.base_url}/api/v1/aiops/incidents"
        owns_client = self._client is None
        client = self._client or httpx.AsyncClient(timeout=self.timeout_seconds)
        try:
            resp = await client.post(url, headers=self._headers(), json=payload)
            if resp.status_code in (200, 201):
                return resp.json()
            logger.warning("Failed to persist AIOps incident: HTTP %s", resp.status_code)
            return None
        except Exception as exc:
            logger.warning("Failed to persist AIOps incident to management-backend: %s", exc)
            return None
        finally:
            if owns_client:
                await client.aclose()

    async def record_decision_by_approval(
        self,
        *,
        approval_id: str,
        decision: str,
        decided_by: str,
    ) -> tuple[int, dict[str, Any] | None]:
        """Persist an Admin Approve/Reject decision from Telegram into management-backend DB."""
        if not self.is_configured:
            return (0, None)

        url = (
            f"{self.base_url}/api/v1/aiops/incidents/by-approval/"
            f"{quote(approval_id.strip(), safe='')}/decision"
        )
        payload = {
            "decision": decision,
            "decidedBy": decided_by[:128],
        }
        owns_client = self._client is None
        decision_timeout = max(self.timeout_seconds, 35.0)
        client = self._client or httpx.AsyncClient(timeout=decision_timeout)
        try:
            resp = await client.patch(url, headers=self._headers(), json=payload)
            body = resp.json() if resp.headers.get("content-type", "").startswith("application/json") else None
            if resp.status_code != 200:
                logger.warning(
                    "Failed to persist approval decision for %s: HTTP %s",
                    approval_id,
                    resp.status_code,
                )
            return (resp.status_code, body if isinstance(body, dict) else None)
        except Exception as exc:
            logger.warning("Failed to persist approval decision for %s: %s", approval_id, exc)
            return (0, None)
        finally:
            if owns_client:
                await client.aclose()

    async def resolve_by_fingerprint(self, fingerprint: str) -> int:
        """Mark active firing incidents with `fingerprint` as resolved in management-backend DB."""
        if not self.is_configured:
            return 0

        url = f"{self.base_url}/api/v1/aiops/incidents/resolve"
        owns_client = self._client is None
        client = self._client or httpx.AsyncClient(timeout=self.timeout_seconds)
        try:
            resp = await client.post(
                url,
                headers=self._headers(),
                json={"fingerprint": fingerprint[:128]},
            )
            if resp.status_code == 200:
                data = resp.json()
                return int(data.get("resolved", 0)) if isinstance(data, dict) else 0
            return 0
        except Exception as exc:
            logger.warning("Failed to mark incident resolved (%s): %s", fingerprint, exc)
            return 0
        finally:
            if owns_client:
                await client.aclose()
