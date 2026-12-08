"""Smart Alert Correlation Engine (`app/correlation/correlator.py`).

Groups cascading firing alerts on the same host across both a single webhook batch
and a bounded sliding time window so `SaSaAgent` executes one unified root-cause
analysis instead of analyzing multiple downstream container symptoms as separate
incidents.
"""

from __future__ import annotations

import hashlib
import re
import time
from collections import OrderedDict
from dataclasses import dataclass

from pydantic import BaseModel, Field

from app.schemas.alert import AlertItem, AlertStatus
from app.schemas.decision import SeverityTier

_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")

_EXCLUDED_HOST_IDS: frozenset[str] = frozenset(
    {
        "",
        "unknown-server",
        "management-ssl-prober",
        "external-ssl-target",
    }
)

_SEVERITY_RANK: dict[SeverityTier, int] = {
    SeverityTier.LOW: 0,
    SeverityTier.MEDIUM: 1,
    SeverityTier.CRITICAL: 2,
}

# Causal Root-Cause Priority Ranking:
# - Tier 0 (100): Host Down / Unreachable
# - Tier 1 (85-95): Host Resource Exhaustion (Memory, Disk, CPU)
# - Tier 2 (40-60): Cascading Container Symptoms on the same host
CAUSAL_PRIORITY: dict[str, int] = {
    # Tier 0: Host Down
    "vmhostdown": 100,
    # Tier 1: Host Resource Exhaustion
    "linuxmemorycritical": 95,
    "linuxmemoryhigh": 90,
    "windowsmemoryhigh": 90,
    "highmemoryandswappressure": 90,
    "highmemoryusage": 90,
    "linuxdisklow": 88,
    "windowsdisklow": 88,
    "linuxcpuhigh": 85,
    "windowscpuhigh": 85,
    # Tier 2: Cascading Container Symptoms on same host
    "containeroomkilled": 60,
    "containerstopped": 50,
    "containerrestartloop": 45,
    "containerunhealthy": 40,
}

_SEVERE_CASCADE_SYMPTOMS: frozenset[str] = frozenset(
    {
        "containeroomkilled",
        "containerstopped",
        "containerdown",
    }
)


def normalize_alert_name(alert_name: str) -> str:
    """Normalize an alert name to lowercase alphanumeric characters for causal ranking."""
    return _NON_ALNUM_RE.sub("", (alert_name or "").lower())


def get_causal_priority(alert: AlertItem) -> int:
    """Return the causal root-cause priority score for an alert (higher = more likely root)."""
    norm = normalize_alert_name(alert.alert_name)
    if norm in CAUSAL_PRIORITY:
        return CAUSAL_PRIORITY[norm]

    # Longest substring match against known causal rules
    for known_key in sorted(CAUSAL_PRIORITY.keys(), key=len, reverse=True):
        if known_key in norm:
            return CAUSAL_PRIORITY[known_key]

    # Domain-aware fallback priority
    if any(kw in norm for kw in ("hostdown", "nodedown", "unreachable")):
        return 100
    if alert.domain == "vm":
        if "memorycritical" in norm or "oom" in norm:
            return 95
        if "memory" in norm or "swap" in norm:
            return 90
        if "disk" in norm or "filesystem" in norm:
            return 88
        if "cpu" in norm or "load" in norm:
            return 85
        return 75
    if alert.domain == "container":
        if "oom" in norm:
            return 60
        if "stopped" in norm or "down" in norm or "dead" in norm:
            return 50
        if "restart" in norm:
            return 45
        if "unhealthy" in norm:
            return 40
        return 35
    return 20


def _map_declared_severity(raw_severity: str) -> SeverityTier:
    lowered = (raw_severity or "").strip().lower()
    if lowered in {"critical", "page", "fatal", "emergency", "p1"}:
        return SeverityTier.CRITICAL
    if lowered in {"low", "info", "informational", "minor", "p3"}:
        return SeverityTier.LOW
    return SeverityTier.MEDIUM


def _extract_container_name(alert: AlertItem) -> str | None:
    raw = (
        (alert.labels.get("container") or "").strip()
        or (alert.labels.get("container_name") or "").strip()
    )
    return raw or None


def _is_external_ssl_alert(alert: AlertItem) -> bool:
    """Return True if the alert represents an independent external SSL probe target."""
    if alert.is_external_ssl:
        return True
    if alert.domain == "ssl":
        has_endpoint = bool((alert.labels.get("endpoint") or "").strip())
        has_filepath = bool((alert.labels.get("filepath") or "").strip())
        if has_endpoint and not has_filepath:
            return True
    return False


def _is_correlatable_host_alert(alert: AlertItem) -> bool:
    """Return True when a firing alert belongs to a concrete host eligible for correlation."""
    if alert.status != AlertStatus.FIRING:
        return False
    if _is_external_ssl_alert(alert):
        return False
    host = (alert.server_id or "").strip()
    if not host or host.lower() in _EXCLUDED_HOST_IDS:
        return False
    return True


def _max_severity(a: SeverityTier, b: SeverityTier) -> SeverityTier:
    return a if _SEVERITY_RANK[a] >= _SEVERITY_RANK[b] else b


def _compute_combined_severity(root: AlertItem, symptoms: list[AlertItem]) -> SeverityTier:
    """Compute escalated severity for a correlated group."""
    root_norm = normalize_alert_name(root.alert_name)
    root_priority = get_causal_priority(root)

    severity = _map_declared_severity(root.declared_severity)
    for sym in symptoms:
        severity = _max_severity(severity, _map_declared_severity(sym.declared_severity))

    # Tier 0 host outage or critical memory root is always CRITICAL
    if root_priority >= 95 or root_norm in {"vmhostdown", "linuxmemorycritical"}:
        return SeverityTier.CRITICAL

    # Escalate to CRITICAL if a host/memory/resource alert cascades into OOM or stopped containers
    symptom_norms = {normalize_alert_name(sym.alert_name) for sym in symptoms}
    has_severe_container_symptom = any(
        (norm in _SEVERE_CASCADE_SYMPTOMS or "oom" in norm or "stopped" in norm)
        for norm in symptom_norms
    )
    if (root_priority >= 85 or root.domain == "vm") and has_severe_container_symptom:
        return SeverityTier.CRITICAL

    # Also escalate if container OOM itself is root with cascading stopped/restart symptoms
    if root_norm in _SEVERE_CASCADE_SYMPTOMS:
        return SeverityTier.CRITICAL

    if len(symptoms) >= 2 and severity == SeverityTier.LOW:
        return SeverityTier.MEDIUM

    return severity


def _build_causal_chain(
    server_id: str,
    root: AlertItem,
    symptoms: list[CorrelatedSymptom],
) -> str:
    """Generate a concise human-readable causal chain summary."""
    count = len(symptoms)
    all_container = all(s.domain == "container" for s in symptoms)
    if all_container:
        noun = "container symptom" if count == 1 else "container symptoms"
    else:
        noun = "correlated symptom" if count == 1 else "correlated symptoms"

    symptom_names = ", ".join(s.alert_name for s in symptoms)
    root_priority = get_causal_priority(root)

    if root_priority >= 100:
        return (
            f"Host {server_id} outage ({root.alert_name}) cascaded into "
            f"{count} {noun}: {symptom_names}"
        )
    if root.domain == "vm" or root_priority >= 85:
        return (
            f"VM {server_id} resource pressure ({root.alert_name}) cascaded into "
            f"{count} {noun}: {symptom_names}"
        )
    return (
        f"Host {server_id} root alert ({root.alert_name}) correlated with "
        f"{count} {noun}: {symptom_names}"
    )


def _compute_group_id(server_id: str, root_fingerprint: str) -> str:
    digest = hashlib.sha256(f"{server_id}:{root_fingerprint}".encode("utf-8")).hexdigest()[:12]
    return f"corr-{digest}"


class CorrelatedSymptom(BaseModel):
    """A downstream/secondary alert absorbed into a root-cause correlation group."""

    alert_name: str
    fingerprint: str
    target_id: str
    domain: str
    severity: str
    container: str | None = None


class CorrelationGroup(BaseModel):
    """Unified root-cause correlation group for a single host within the sliding window."""

    group_id: str
    server_id: str
    root_alert_name: str
    root_fingerprint: str
    root_domain: str
    symptoms: list[CorrelatedSymptom] = Field(default_factory=list)
    suppressed_count: int
    combined_severity: SeverityTier
    causal_chain: str
    window_seconds: int


@dataclass
class _ActiveAlertEntry:
    alert: AlertItem
    fingerprint: str
    first_seen: float
    last_seen: float


class AlertCorrelator:
    """Correlates cascading host/container alerts across batches and a sliding time window."""

    def __init__(self, window_seconds: int = 120, max_groups: int = 512) -> None:
        self.window_seconds = max(1, int(window_seconds))
        self.max_groups = max(1, int(max_groups))
        # OrderedDict[server_id, dict[fingerprint, _ActiveAlertEntry]]
        self._hosts: OrderedDict[str, dict[str, _ActiveAlertEntry]] = OrderedDict()
        # Reverse index for O(1) fingerprint cleanup
        self._fp_to_host: dict[str, str] = {}

    def _prune_expired(self, current: float) -> None:
        """Evict entries older than `window_seconds` from sliding memory."""
        empty_hosts: list[str] = []
        for host_id, entries in self._hosts.items():
            expired_fps = [
                fp
                for fp, entry in entries.items()
                if (current - entry.last_seen) > self.window_seconds
            ]
            for fp in expired_fps:
                entries.pop(fp, None)
                if self._fp_to_host.get(fp) == host_id:
                    self._fp_to_host.pop(fp, None)
            if not entries:
                empty_hosts.append(host_id)
        for host_id in empty_hosts:
            self._hosts.pop(host_id, None)

    def _evict_overflow_hosts(self) -> None:
        """Keep tracked host count bounded by `max_groups` (LRU eviction)."""
        while len(self._hosts) > self.max_groups:
            evicted_host, entries = self._hosts.popitem(last=False)
            for fp in entries:
                if self._fp_to_host.get(fp) == evicted_host:
                    self._fp_to_host.pop(fp, None)

    def _upsert_alert(self, host_id: str, alert: AlertItem, fp: str, current: float) -> None:
        if host_id in self._hosts:
            self._hosts.move_to_end(host_id)
            entries = self._hosts[host_id]
        else:
            entries = {}
            self._hosts[host_id] = entries

        existing = entries.get(fp)
        if existing is not None:
            existing.alert = alert
            existing.last_seen = current
        else:
            entries[fp] = _ActiveAlertEntry(
                alert=alert,
                fingerprint=fp,
                first_seen=current,
                last_seen=current,
            )
        self._fp_to_host[fp] = host_id
        self._evict_overflow_hosts()

    @staticmethod
    def _rank_key(entry: _ActiveAlertEntry) -> tuple[int, int, float, str]:
        """Sort key putting highest-priority causal root first (when sorted descending/keyed)."""
        priority = get_causal_priority(entry.alert)
        sev_rank = _SEVERITY_RANK[_map_declared_severity(entry.alert.declared_severity)]
        # Higher priority and severity win; earlier first_seen wins (negated); deterministic fp tiebreak
        return (-priority, -sev_rank, entry.first_seen, entry.fingerprint)

    def correlate_batch(
        self,
        alerts: list[AlertItem],
        *,
        now: float | None = None,
    ) -> tuple[list[AlertItem], dict[str, CorrelationGroup]]:
        """Correlate incoming alerts with both batch peers and active sliding-window alerts.

        Returns `(primary_alerts_to_analyze, groups_by_root_fingerprint)`.
        - Independent alerts (e.g. external SSL, unknown-server, resolved) pass through untouched.
        - Host cascades sharing a `server_id` elect one highest-priority root alert and absorb
          lower-priority symptoms into a `CorrelationGroup`.
        - When a symptom arrives after its root was already processed within `window_seconds`,
          the symptom is suppressed (not returned in `primary_alerts_to_analyze`), while the
          updated `CorrelationGroup` is returned in `groups_by_root_fingerprint`.
        """
        current = time.monotonic() if now is None else float(now)
        self._prune_expired(current)

        primary_alerts: list[AlertItem] = []
        groups_by_root_fp: dict[str, CorrelationGroup] = {}

        # Preserve host encounter order and track fingerprints present in THIS batch
        touched_hosts: list[str] = []
        touched_hosts_set: set[str] = set()
        batch_fps_by_host: dict[str, set[str]] = {}
        passthrough_positions: list[tuple[str, AlertItem | str]] = []

        for alert in alerts:
            fp = alert.compute_fingerprint()
            if alert.status == AlertStatus.RESOLVED:
                self.clear_fingerprint(fp)
                passthrough_positions.append(("direct", alert))
                continue

            if not _is_correlatable_host_alert(alert):
                passthrough_positions.append(("direct", alert))
                continue

            host_id = alert.server_id.strip()
            self._upsert_alert(host_id, alert, fp, current)
            batch_fps_by_host.setdefault(host_id, set()).add(fp)
            if host_id not in touched_hosts_set:
                touched_hosts_set.add(host_id)
                touched_hosts.append(host_id)
                passthrough_positions.append(("host", host_id))

        host_primary_alert: dict[str, AlertItem | None] = {}
        for host_id in touched_hosts:
            entries = self._hosts.get(host_id, {})
            if not entries:
                host_primary_alert[host_id] = None
                continue

            ranked = sorted(entries.values(), key=self._rank_key)
            root_entry = ranked[0]
            symptom_entries = ranked[1:]
            root_alert = root_entry.alert
            root_fp = root_entry.fingerprint

            if symptom_entries:
                symptom_alerts = [e.alert for e in symptom_entries]
                symptoms = [
                    CorrelatedSymptom(
                        alert_name=e.alert.alert_name,
                        fingerprint=e.fingerprint,
                        target_id=e.alert.target_id,
                        domain=e.alert.domain,
                        severity=e.alert.declared_severity,
                        container=_extract_container_name(e.alert),
                    )
                    for e in symptom_entries
                ]
                combined_severity = _compute_combined_severity(root_alert, symptom_alerts)
                causal_chain = _build_causal_chain(host_id, root_alert, symptoms)
                groups_by_root_fp[root_fp] = CorrelationGroup(
                    group_id=_compute_group_id(host_id, root_fp),
                    server_id=host_id,
                    root_alert_name=root_alert.alert_name,
                    root_fingerprint=root_fp,
                    root_domain=root_alert.domain,
                    symptoms=symptoms,
                    suppressed_count=len(symptoms),
                    combined_severity=combined_severity,
                    causal_chain=causal_chain,
                    window_seconds=self.window_seconds,
                )

            # Emit root_alert for analysis only if the root itself arrived in this batch;
            # otherwise the incoming alerts were downstream symptoms suppressed under an
            # already-active root alert.
            if root_fp in batch_fps_by_host.get(host_id, set()):
                host_primary_alert[host_id] = root_alert
            else:
                host_primary_alert[host_id] = None

        for kind, item in passthrough_positions:
            if kind == "direct":
                assert isinstance(item, AlertItem)
                primary_alerts.append(item)
            else:
                assert isinstance(item, str)
                chosen = host_primary_alert.get(item)
                if chosen is not None:
                    primary_alerts.append(chosen)

        return primary_alerts, groups_by_root_fp

    def clear_host(self, server_id: str) -> None:
        """Remove all active correlation state for `server_id`."""
        key = (server_id or "").strip()
        entries = self._hosts.pop(key, None)
        if entries:
            for fp in entries:
                if self._fp_to_host.get(fp) == key:
                    self._fp_to_host.pop(fp, None)

    def clear_fingerprint(self, fingerprint: str) -> None:
        """Remove a single resolved alert fingerprint from active correlation state."""
        fp = (fingerprint or "").strip()
        if not fp:
            return
        host_id = self._fp_to_host.pop(fp, None)
        if host_id is None:
            # Fallback scan in case of unexpected state
            for hid, entries in list(self._hosts.items()):
                if fp in entries:
                    entries.pop(fp, None)
                    if not entries:
                        self._hosts.pop(hid, None)
            return

        entries = self._hosts.get(host_id)
        if entries is not None:
            entries.pop(fp, None)
            if not entries:
                self._hosts.pop(host_id, None)
