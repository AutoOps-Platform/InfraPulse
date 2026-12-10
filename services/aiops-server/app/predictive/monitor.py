"""Predictive Monitoring & Anomaly Early Warning Engine (`app/predictive/monitor.py`).

Pure-stdlib deterministic math analyzers (`math`, `statistics`) for:
1. Resource exhaustion forecasting via Ordinary Least Squares (OLS) linear regression
   (Memory %, Disk % approaching saturation thresholds before hard alerts fire).
2. Same-hour historical baseline spike detection via Z-score + ratio + absolute delta
   guards (CPU spikes, abnormal Network Rx/Tx surges).
3. Fleet-wide async AMP range scanning (`PredictiveMonitor.scan_fleet`).
"""

from __future__ import annotations

import asyncio
import math
import statistics
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

from app.schemas.decision import SeverityTier
from app.tools.amp_client import AMPClient, AMPQueryError

_SEVERITY_ORDER: dict[SeverityTier, int] = {
    SeverityTier.CRITICAL: 0,
    SeverityTier.MEDIUM: 1,
    SeverityTier.LOW: 2,
}

_EXCLUDED_SERVER_IDS: frozenset[str] = frozenset(
    {
        "",
        "unknown-server",
        "management-ssl-prober",
    }
)


class TimeSeriesPoint(BaseModel):
    """Single `(timestamp, value)` observation in a metric time series."""

    timestamp: float
    value: float


class PredictiveWarning(BaseModel):
    """Proactive exhaustion forecast or anomaly spike early warning."""

    server_id: str
    domain: str = "vm"
    metric: str
    forecast_type: Literal["exhaustion", "spike"]
    severity: SeverityTier
    current_value: float
    threshold: float
    slope_per_hour: float | None = None
    eta_hours: float | None = None
    z_score: float | None = None
    baseline_mean: float | None = None
    r_squared: float | None = None
    recommended_action_id: str | None = None
    message: str


class PredictiveScanReport(BaseModel):
    """Summary report produced by `PredictiveMonitor.scan_fleet`."""

    scanned_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    lookback_hours: int
    scanned_hosts: int
    warnings: list[PredictiveWarning] = Field(default_factory=list)
    early_alerts_sent: int = 0
    degraded: bool = False
    summary: str


def _recommend_action_for_metric(metric: str, domain: str) -> str | None:
    lowered = (metric or "").lower()
    if "disk" in lowered or "filesystem" in lowered or "storage" in lowered:
        return "cleanup-temp-directory"
    if domain == "container":
        return "collect-container-diagnostics"
    if any(kw in lowered for kw in ("mem", "ram", "swap", "cpu")):
        return "restart-approved-service"
    return None


def _is_percentage_metric(metric: str) -> bool:
    lowered = (metric or "").lower()
    return any(kw in lowered for kw in ("pct", "percent", "usage", "mem", "ram", "disk", "cpu"))


def forecast_exhaustion(
    server_id: str,
    metric: str,
    points: Sequence[TimeSeriesPoint],
    *,
    threshold: float = 95.0,
    warn_within_hours: float = 24.0,
    critical_within_hours: float = 4.0,
    domain: str = "vm",
) -> PredictiveWarning | None:
    """Forecast time-to-exhaustion via OLS linear regression (`value = a + b * hours`).

    Returns a `PredictiveWarning(forecast_type="exhaustion")` when:
    - At least 3 finite points are provided with a strictly positive time span.
    - Fitted `slope_per_hour > 0.05`.
    - Either `current_value >= threshold` or `0 < eta_hours <= warn_within_hours`.
    """
    clean = [
        p
        for p in points
        if math.isfinite(p.timestamp) and math.isfinite(p.value)
    ]
    if len(clean) < 3:
        return None

    clean.sort(key=lambda p: p.timestamp)
    t0 = clean[0].timestamp
    xs = [(p.timestamp - t0) / 3600.0 for p in clean]
    ys = [p.value for p in clean]

    if xs[-1] <= 0.0:
        return None

    x_mean = statistics.fmean(xs)
    y_mean = statistics.fmean(ys)

    sxx = sum((x - x_mean) ** 2 for x in xs)
    if sxx <= 1e-12:
        return None

    sxy = sum((x - x_mean) * (y - y_mean) for x, y in zip(xs, ys))
    slope_per_hour = sxy / sxx
    if slope_per_hour <= 0.05:
        return None

    intercept = y_mean - slope_per_hour * x_mean
    ss_tot = sum((y - y_mean) ** 2 for y in ys)
    ss_res = sum((y - (intercept + slope_per_hour * x)) ** 2 for x, y in zip(xs, ys))
    r_squared = 1.0 - (ss_res / ss_tot) if ss_tot > 1e-12 else 1.0
    r_squared = max(0.0, min(1.0, r_squared))

    current_value = ys[-1]
    if current_value >= threshold:
        eta_hours = 0.0
        severity = SeverityTier.CRITICAL
        message = (
            f"Predictive exhaustion on {server_id} ({metric}): current={current_value:.1f} "
            f"already reached threshold {threshold:.1f} (+{slope_per_hour:.2f}/h, R2={r_squared:.2f})."
        )
    else:
        eta_hours = (threshold - current_value) / slope_per_hour
        if eta_hours <= 0.0 or eta_hours > warn_within_hours:
            return None

        if eta_hours <= critical_within_hours:
            severity = SeverityTier.CRITICAL
        elif eta_hours <= 12.0:
            severity = SeverityTier.MEDIUM
        else:
            severity = SeverityTier.LOW

        message = (
            f"Predictive exhaustion on {server_id} ({metric}): current={current_value:.1f} "
            f"rising +{slope_per_hour:.2f}/h (R2={r_squared:.2f}), projected to reach "
            f"{threshold:.1f} in ~{eta_hours:.1f}h."
        )

    return PredictiveWarning(
        server_id=server_id,
        domain=domain,
        metric=metric,
        forecast_type="exhaustion",
        severity=severity,
        current_value=round(current_value, 4),
        threshold=round(threshold, 4),
        slope_per_hour=round(slope_per_hour, 4),
        eta_hours=round(eta_hours, 4),
        r_squared=round(r_squared, 4),
        recommended_action_id=_recommend_action_for_metric(metric, domain),
        message=message,
    )


def detect_hourly_spike(
    server_id: str,
    metric: str,
    current_value: float,
    hourly_baseline_values: Sequence[float],
    *,
    z_threshold: float = 3.0,
    min_ratio: float = 2.2,
    min_abs_delta: float = 10.0,
    domain: str = "vm",
) -> PredictiveWarning | None:
    """Detect an abnormal upward spike relative to same-hour historical baseline samples.

    Guards against near-zero standard deviation and quiet idle metrics using both
    `min_abs_delta` and `min_ratio`.
    """
    if not math.isfinite(current_value):
        return None

    baseline = [float(v) for v in hourly_baseline_values if math.isfinite(v)]
    if len(baseline) < 3:
        return None

    baseline_mean = statistics.fmean(baseline)
    delta = current_value - baseline_mean
    if delta < min_abs_delta:
        return None

    stdev = statistics.stdev(baseline)
    ratio = (current_value / baseline_mean) if baseline_mean > 1e-9 else float("inf")

    if stdev <= 1e-6:
        # Constant / near-constant baseline: require ratio guard + min_abs_delta floor
        if baseline_mean > 1e-9 and current_value < baseline_mean * min_ratio:
            return None
        effective_scale = max(abs(baseline_mean) * 0.1, 1.0)
        z_score = max(z_threshold, delta / effective_scale)
        effective_threshold = max(baseline_mean * min_ratio, baseline_mean + min_abs_delta)
    else:
        z_score = delta / stdev
        if z_score < z_threshold:
            return None
        effective_threshold = baseline_mean + max(z_threshold * stdev, min_abs_delta)

    is_critical = (
        z_score >= (z_threshold * 2.0)
        or (math.isfinite(ratio) and ratio >= (min_ratio * 2.0))
        or (_is_percentage_metric(metric) and current_value >= 85.0)
    )
    severity = SeverityTier.CRITICAL if is_critical else SeverityTier.MEDIUM

    ratio_note = f"{ratio:.1f}x baseline" if math.isfinite(ratio) else "surge above zero baseline"
    message = (
        f"Anomaly spike on {server_id} ({metric}): current={current_value:.1f} vs "
        f"hourly baseline={baseline_mean:.1f} ({ratio_note}, z={z_score:.2f})."
    )

    return PredictiveWarning(
        server_id=server_id,
        domain=domain,
        metric=metric,
        forecast_type="spike",
        severity=severity,
        current_value=round(current_value, 4),
        threshold=round(effective_threshold, 4),
        z_score=round(z_score, 4),
        baseline_mean=round(baseline_mean, 4),
        recommended_action_id=_recommend_action_for_metric(metric, domain),
        message=message,
    )


@dataclass(frozen=True, slots=True)
class _FleetMetricSpec:
    metric_name: str
    promql: str
    mode: Literal["exhaustion", "spike"]
    threshold: float = 95.0
    min_abs_delta: float = 10.0
    domain: str = "vm"


# Fleet-wide PromQL queries aligned with Grafana Alloy / node_exporter / windows_exporter
_FLEET_METRIC_SPECS: tuple[_FleetMetricSpec, ...] = (
    _FleetMetricSpec(
        metric_name="linux_memory_usage_pct",
        promql="(1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes) * 100",
        mode="exhaustion",
        threshold=95.0,
    ),
    _FleetMetricSpec(
        metric_name="windows_memory_usage_pct",
        promql=(
            "(1 - (windows_memory_physical_free_bytes or windows_memory_available_bytes) "
            "/ (windows_memory_physical_total_bytes or windows_cs_physical_memory_bytes)) * 100"
        ),
        mode="exhaustion",
        threshold=95.0,
    ),
    _FleetMetricSpec(
        metric_name="linux_disk_usage_pct",
        promql=(
            'max by (server_id) ((1 - node_filesystem_avail_bytes{fstype!="rootfs"} '
            '/ node_filesystem_size_bytes{fstype!="rootfs"}) * 100)'
        ),
        mode="exhaustion",
        threshold=90.0,
    ),
    _FleetMetricSpec(
        metric_name="windows_disk_usage_pct",
        promql=(
            "max by (server_id) ((1 - windows_logical_disk_free_bytes "
            "/ windows_logical_disk_size_bytes) * 100)"
        ),
        mode="exhaustion",
        threshold=90.0,
    ),
    _FleetMetricSpec(
        metric_name="linux_cpu_usage_pct",
        promql='100 - avg by (server_id) (rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100',
        mode="spike",
        min_abs_delta=15.0,
    ),
    _FleetMetricSpec(
        metric_name="windows_cpu_usage_pct",
        promql='100 - avg by (server_id) (rate(windows_cpu_time_total{mode="idle"}[5m])) * 100',
        mode="spike",
        min_abs_delta=15.0,
    ),
    _FleetMetricSpec(
        metric_name="linux_network_traffic_rate",
        promql=(
            'sum by (server_id) (rate(node_network_receive_bytes_total{device!="lo"}[5m]) '
            '+ rate(node_network_transmit_bytes_total{device!="lo"}[5m]))'
        ),
        mode="spike",
        min_abs_delta=10.0,
    ),
    _FleetMetricSpec(
        metric_name="windows_network_traffic_rate",
        promql="sum by (server_id) (rate(windows_net_bytes_total[5m]))",
        mode="spike",
        min_abs_delta=10.0,
    ),
)


def _extract_same_hour_baseline(points: Sequence[TimeSeriesPoint]) -> list[float]:
    """Extract historical baseline values for spike detection.

    Prefers samples matching the latest observation's UTC hour-of-day when at least
    3 historical same-hour samples exist (multi-day lookback), falling back to all
    preceding samples in the window.
    """
    if len(points) < 4:
        return []
    ordered = sorted(points, key=lambda p: p.timestamp)
    latest = ordered[-1]
    prior = ordered[:-1]

    latest_hour = datetime.fromtimestamp(latest.timestamp, tz=UTC).hour
    same_hour = [
        p.value
        for p in prior
        if datetime.fromtimestamp(p.timestamp, tz=UTC).hour == latest_hour
    ]
    if len(same_hour) >= 3:
        return same_hour
    return [p.value for p in prior]


def _parse_prometheus_matrix(payload: dict[str, Any]) -> list[tuple[str, list[TimeSeriesPoint]]]:
    """Parse an AMP `query_range` matrix response into `(server_id, points)` pairs."""
    data = payload.get("data")
    if not isinstance(data, dict):
        return []
    result = data.get("result")
    if not isinstance(result, list):
        return []

    parsed_series: list[tuple[str, list[TimeSeriesPoint]]] = []
    for entry in result:
        if not isinstance(entry, dict):
            continue
        labels = entry.get("metric")
        if not isinstance(labels, dict):
            labels = {}
        server_id = str(
            labels.get("server_id")
            or labels.get("instance")
            or labels.get("host")
            or ""
        ).strip()
        if not server_id or server_id.lower() in _EXCLUDED_SERVER_IDS:
            continue

        raw_values = entry.get("values")
        if not isinstance(raw_values, list):
            continue

        points: list[TimeSeriesPoint] = []
        for pair in raw_values:
            if not isinstance(pair, (list, tuple)) or len(pair) < 2:
                continue
            try:
                ts = float(pair[0])
                val = float(pair[1])
            except (TypeError, ValueError):
                continue
            if math.isfinite(ts) and math.isfinite(val):
                points.append(TimeSeriesPoint(timestamp=ts, value=val))

        if points:
            parsed_series.append((server_id, points))
    return parsed_series


class PredictiveMonitor:
    """Predictive Monitoring & Anomaly Early Warning orchestrator."""

    def __init__(self, amp_client: AMPClient | None = None) -> None:
        self.amp_client = amp_client

    def analyze_series(
        self,
        server_id: str,
        metric: str,
        points: Sequence[TimeSeriesPoint],
        *,
        baseline_points: Sequence[TimeSeriesPoint] | Sequence[float] | None = None,
        threshold: float = 95.0,
        domain: str = "vm",
        warn_within_hours: float = 24.0,
        critical_within_hours: float = 4.0,
        z_threshold: float = 3.0,
        min_ratio: float = 2.2,
        min_abs_delta: float = 10.0,
    ) -> list[PredictiveWarning]:
        """Run both exhaustion forecasting and spike detection on a metric series."""
        warnings: list[PredictiveWarning] = []
        ordered = sorted(
            (p for p in points if math.isfinite(p.timestamp) and math.isfinite(p.value)),
            key=lambda p: p.timestamp,
        )
        if not ordered:
            return warnings

        exhaustion = forecast_exhaustion(
            server_id,
            metric,
            ordered,
            threshold=threshold,
            warn_within_hours=warn_within_hours,
            critical_within_hours=critical_within_hours,
            domain=domain,
        )
        if exhaustion is not None:
            warnings.append(exhaustion)

        baseline_values: list[float]
        if baseline_points is not None:
            baseline_values = [
                float(item.value) if isinstance(item, TimeSeriesPoint) else float(item)
                for item in baseline_points
            ]
        else:
            baseline_values = _extract_same_hour_baseline(ordered)

        if baseline_values:
            spike = detect_hourly_spike(
                server_id,
                metric,
                ordered[-1].value,
                baseline_values,
                z_threshold=z_threshold,
                min_ratio=min_ratio,
                min_abs_delta=min_abs_delta,
                domain=domain,
            )
            if spike is not None:
                warnings.append(spike)

        return warnings

    async def scan_fleet(self, *, lookback_hours: int = 24) -> PredictiveScanReport:
        """Scan all active fleet hosts via AMP `query_range` for early exhaustion and spikes."""
        bounded_lookback = max(1, int(lookback_hours))
        scanned_at = datetime.now(UTC)

        if self.amp_client is None or not self.amp_client.is_configured:
            return PredictiveScanReport(
                scanned_at=scanned_at,
                lookback_hours=bounded_lookback,
                scanned_hosts=0,
                warnings=[],
                early_alerts_sent=0,
                degraded=True,
                summary=(
                    "AMP client is not configured; predictive fleet scan skipped "
                    "(degraded mode)."
                ),
            )

        end_ts = scanned_at.timestamp()
        start_ts = end_ts - bounded_lookback * 3600.0
        step_seconds = 300 if bounded_lookback <= 24 else (900 if bounded_lookback <= 72 else 3600)

        async def _run_spec(
            spec: _FleetMetricSpec,
        ) -> tuple[_FleetMetricSpec, dict[str, Any] | None, str | None]:
            try:
                assert self.amp_client is not None
                payload = await self.amp_client.query_range(
                    spec.promql,
                    start=start_ts,
                    end=end_ts,
                    step=step_seconds,
                )
                return spec, payload, None
            except (AMPQueryError, Exception) as exc:
                return spec, None, str(exc)

        results = await asyncio.gather(*(_run_spec(spec) for spec in _FLEET_METRIC_SPECS))

        scanned_hosts: set[str] = set()
        warnings: list[PredictiveWarning] = []
        failed_queries = 0

        for spec, payload, error in results:
            if error is not None or payload is None:
                failed_queries += 1
                continue

            for server_id, points in _parse_prometheus_matrix(payload):
                scanned_hosts.add(server_id)
                if spec.mode == "exhaustion":
                    warning = forecast_exhaustion(
                        server_id,
                        spec.metric_name,
                        points,
                        threshold=spec.threshold,
                        domain=spec.domain,
                    )
                    if warning is not None:
                        warnings.append(warning)
                else:
                    ordered = sorted(points, key=lambda p: p.timestamp)
                    baseline_vals = _extract_same_hour_baseline(ordered)
                    if baseline_vals:
                        warning = detect_hourly_spike(
                            server_id,
                            spec.metric_name,
                            ordered[-1].value,
                            baseline_vals,
                            min_abs_delta=spec.min_abs_delta,
                            domain=spec.domain,
                        )
                        if warning is not None:
                            warnings.append(warning)

        warnings.sort(key=lambda w: (_SEVERITY_ORDER[w.severity], w.server_id, w.metric))
        degraded = failed_queries > 0
        degraded_note = (
            f" ({failed_queries}/{len(_FLEET_METRIC_SPECS)} AMP range queries failed)"
            if degraded
            else ""
        )
        summary = (
            f"Scanned {len(scanned_hosts)} host(s) over {bounded_lookback}h: "
            f"{len(warnings)} predictive warning(s) detected{degraded_note}."
        )

        return PredictiveScanReport(
            scanned_at=scanned_at,
            lookback_hours=bounded_lookback,
            scanned_hosts=len(scanned_hosts),
            warnings=warnings,
            early_alerts_sent=0,
            degraded=degraded,
            summary=summary,
        )
