"""Read-only Grafana Loki query client with safe LogQL construction and secret redaction.

Used by SaSa AI (both Webhook RCA and Agentic Chat) to fetch bounded container,
systemd, and Windows Event logs from the private central ECS Loki endpoint.
"""

from __future__ import annotations

import re
import time
from datetime import datetime, timezone
from typing import Any

import httpx
from pydantic import BaseModel, Field

from app.config import AIOpsSettings

ALLOWED_LOG_SOURCES: frozenset[str] = frozenset({"all", "docker", "systemd", "windows"})
MAX_LINE_LENGTH = 400
MAX_LOG_LIMIT = 80
MAX_WINDOW_MINUTES = 120

_SECRET_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._\-+/=]{8,}"), "Bearer [REDACTED]"),
    (re.compile(r"(?i)\b(password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*['\"]?[^\s'\",;]{4,}"), r"\1=[REDACTED]"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "[REDACTED_AWS_KEY]"),
    (re.compile(r"\bsk-[A-Za-z0-9_\-]{12,}\b"), "[REDACTED_API_KEY]"),
    (re.compile(r"(?i)postgres(?:ql)?://[^\s'\"]+"), "postgresql://[REDACTED]"),
)


def _escape_logql_label(value: str) -> str:
    """Escape a label value for exact-match LogQL double-quoted strings."""
    cleaned = re.sub(r"[\r\n\x00-\x1f]", "", value.strip())[:128]
    return cleaned.replace("\\", "\\\\").replace('"', '\\"')


def _escape_logql_regex_literal(value: str) -> str:
    """Escape arbitrary user text into a safe case-insensitive LogQL regex filter."""
    cleaned = re.sub(r"[\r\n\x00-\x1f]", " ", value.strip())[:128]
    escaped = re.escape(cleaned).replace("\\", "\\\\").replace('"', '\\"')
    return escaped


def redact_log_line(line: str, *, max_length: int = MAX_LINE_LENGTH) -> str:
    """Strip control characters, mask common secret patterns, and clamp length."""
    cleaned = re.sub(r"[\r\x00-\x08\x0b\x0c\x0e-\x1f]", " ", str(line or "")).strip()
    for pattern, repl in _SECRET_PATTERNS:
        cleaned = pattern.sub(repl, cleaned)
    if len(cleaned) > max_length:
        return cleaned[: max_length - 3] + "..."
    return cleaned


def build_logql(
    *,
    server_id: str | None = None,
    source: str = "all",
    container: str | None = None,
    unit: str | None = None,
    keyword: str | None = None,
) -> str:
    """Build a bounded, injection-safe LogQL selector from allowlisted parameters."""
    norm_source = (source or "all").strip().lower()
    if norm_source not in ALLOWED_LOG_SOURCES:
        norm_source = "all"

    matchers: list[str] = []
    if server_id and server_id.strip():
        matchers.append(f'server_id="{_escape_logql_label(server_id)}"')

    if norm_source == "all":
        if container and container.strip():
            matchers.append('job="docker"')
        elif unit and unit.strip():
            matchers.append('job="systemd"')
        else:
            matchers.append('job=~"docker|systemd|windows"')
    else:
        matchers.append(f'job="{norm_source}"')

    if container and container.strip():
        matchers.append(f'container="{_escape_logql_label(container)}"')
    if unit and unit.strip():
        matchers.append(f'unit="{_escape_logql_label(unit)}"')

    expr = "{" + ", ".join(matchers) + "}"
    if keyword and keyword.strip():
        expr += f' |~ "(?i){_escape_logql_regex_literal(keyword)}"'
    return expr


class LokiLogEntry(BaseModel):
    timestamp: str
    labels: dict[str, str] = Field(default_factory=dict)
    line: str


class LokiQueryResult(BaseModel):
    ok: bool = True
    degraded: bool = False
    source: str = "loki_live"
    logql: str = ""
    window_minutes: int = 15
    entries: list[LokiLogEntry] = Field(default_factory=list)
    error: str | None = None


class LokiClient:
    """Async HTTP client for querying the internal Grafana Loki API."""

    def __init__(
        self,
        settings: AIOpsSettings | None = None,
        *,
        endpoint: str | None = None,
        timeout_seconds: float | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        raw_endpoint = (
            endpoint
            if endpoint is not None
            else (settings.LOKI_ENDPOINT if settings is not None else "")
        )
        self.endpoint = raw_endpoint.strip().rstrip("/")
        self.timeout_seconds = (
            float(timeout_seconds)
            if timeout_seconds is not None
            else (float(settings.LOKI_TIMEOUT_SECONDS) if settings is not None else 8.0)
        )
        self._client = http_client

    @property
    def is_configured(self) -> bool:
        return bool(self.endpoint)

    async def query_range(
        self,
        *,
        server_id: str | None = None,
        source: str = "all",
        container: str | None = None,
        unit: str | None = None,
        keyword: str | None = None,
        window_minutes: int = 15,
        limit: int = 40,
    ) -> LokiQueryResult:
        """Query bounded recent log entries from Loki `/loki/api/v1/query_range`."""
        clamped_window = max(1, min(int(window_minutes or 15), MAX_WINDOW_MINUTES))
        clamped_limit = max(1, min(int(limit or 40), MAX_LOG_LIMIT))
        logql = build_logql(
            server_id=server_id,
            source=source,
            container=container,
            unit=unit,
            keyword=keyword,
        )

        if not self.is_configured:
            return LokiQueryResult(
                ok=False,
                degraded=True,
                source="loki_unconfigured",
                logql=logql,
                window_minutes=clamped_window,
                error="LOKI_ENDPOINT is not configured.",
            )

        now_ns = time.time_ns()
        start_ns = now_ns - clamped_window * 60 * 1_000_000_000
        url = f"{self.endpoint}/loki/api/v1/query_range"
        params = {
            "query": logql,
            "start": str(start_ns),
            "end": str(now_ns),
            "limit": str(clamped_limit),
            "direction": "backward",
        }

        try:
            if self._client is not None:
                resp = await self._client.get(url, params=params, timeout=self.timeout_seconds)
            else:
                async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
                    resp = await client.get(url, params=params)
        except Exception as exc:
            return LokiQueryResult(
                ok=False,
                degraded=True,
                source="loki_error",
                logql=logql,
                window_minutes=clamped_window,
                error=f"Loki request failed: {exc}",
            )

        if resp.status_code >= 400:
            return LokiQueryResult(
                ok=False,
                degraded=True,
                source="loki_error",
                logql=logql,
                window_minutes=clamped_window,
                error=f"Loki HTTP {resp.status_code}: {resp.text[:200]}",
            )

        try:
            body: dict[str, Any] = resp.json()
        except Exception as exc:
            return LokiQueryResult(
                ok=False,
                degraded=True,
                source="loki_error",
                logql=logql,
                window_minutes=clamped_window,
                error=f"Invalid Loki JSON response: {exc}",
            )

        streams = ((body.get("data") or {}).get("result")) or []
        raw_rows: list[tuple[int, dict[str, str], str]] = []
        for stream in streams:
            stream_labels = {
                str(k): str(v)
                for k, v in (stream.get("stream") or {}).items()
                if k in {"server_id", "job", "container", "unit", "level", "channel", "platform"}
            }
            for pair in stream.get("values") or []:
                if not isinstance(pair, (list, tuple)) or len(pair) < 2:
                    continue
                try:
                    ts_ns = int(pair[0])
                except (TypeError, ValueError):
                    ts_ns = 0
                raw_rows.append((ts_ns, stream_labels, redact_log_line(str(pair[1]))))

        # Sort newest first and clamp to limit
        raw_rows.sort(key=lambda item: item[0], reverse=True)
        entries: list[LokiLogEntry] = []
        for ts_ns, lbls, line in raw_rows[:clamped_limit]:
            ts_iso = (
                datetime.fromtimestamp(ts_ns / 1_000_000_000, tz=timezone.utc).strftime(
                    "%Y-%m-%dT%H:%M:%SZ"
                )
                if ts_ns > 0
                else ""
            )
            entries.append(LokiLogEntry(timestamp=ts_iso, labels=lbls, line=line))

        return LokiQueryResult(
            ok=True,
            degraded=False,
            source="loki_live",
            logql=logql,
            window_minutes=clamped_window,
            entries=entries,
        )
