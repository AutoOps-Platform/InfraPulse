"""Unit tests for Smart Alert Correlation (`app/correlation/`) and Predictive Monitoring (`app/predictive/`)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock

import pytest

from app.correlation import (
    CAUSAL_PRIORITY,
    AlertCorrelator,
    CorrelationGroup,
)
from app.predictive import (
    PredictiveMonitor,
    TimeSeriesPoint,
    detect_hourly_spike,
    forecast_exhaustion,
)
from app.schemas.alert import AlertItem, AlertStatus
from app.schemas.decision import SeverityTier
from app.tools.amp_client import AMPClient, AMPQueryError


def _make_alert(
    alertname: str,
    *,
    server_id: str | None = "srv-01",
    severity: str = "warning",
    container: str | None = None,
    status: AlertStatus = AlertStatus.FIRING,
    extra_labels: dict[str, str] | None = None,
) -> AlertItem:
    labels: dict[str, str] = {
        "alertname": alertname,
        "severity": severity,
    }
    if server_id is not None:
        labels["server_id"] = server_id
    if container is not None:
        labels["container"] = container
    if extra_labels:
        labels.update(extra_labels)
    return AlertItem(status=status, labels=labels)


# ---------------------------------------------------------------------------
# Smart Alert Correlation Engine Tests
# ---------------------------------------------------------------------------


def test_causal_priority_tiers() -> None:
    """Verify causal ranking tiers: Host Down > Host Resource > Container Symptoms."""
    assert CAUSAL_PRIORITY["vmhostdown"] > CAUSAL_PRIORITY["linuxmemorycritical"]
    assert CAUSAL_PRIORITY["linuxmemorycritical"] > CAUSAL_PRIORITY["linuxmemoryhigh"]
    assert CAUSAL_PRIORITY["linuxmemoryhigh"] > CAUSAL_PRIORITY["linuxdisklow"]
    assert CAUSAL_PRIORITY["linuxdisklow"] > CAUSAL_PRIORITY["linuxcpuhigh"]
    assert CAUSAL_PRIORITY["linuxcpuhigh"] > CAUSAL_PRIORITY["containeroomkilled"]
    assert CAUSAL_PRIORITY["containeroomkilled"] > CAUSAL_PRIORITY["containerstopped"]
    assert CAUSAL_PRIORITY["containerstopped"] > CAUSAL_PRIORITY["containerrestartloop"]
    assert CAUSAL_PRIORITY["containerrestartloop"] > CAUSAL_PRIORITY["containerunhealthy"]


def test_single_batch_four_alert_cascade_collapses_to_single_root() -> None:
    """4 cascading alerts on same VM collapse into 1 unified root group (LinuxMemoryHigh)."""
    correlator = AlertCorrelator(window_seconds=120)

    mem_alert = _make_alert("LinuxMemoryHigh", server_id="srv-01", severity="warning")
    oom_alert = _make_alert(
        "ContainerOOMKilled", server_id="srv-01", severity="warning", container="api-worker"
    )
    stopped_alert = _make_alert(
        "ContainerStopped", server_id="srv-01", severity="warning", container="api-worker"
    )
    restart_alert = _make_alert(
        "ContainerRestartLoop", server_id="srv-01", severity="warning", container="redis-cache"
    )

    # Pass in intentionally shuffled order (container symptoms before root)
    primary, groups = correlator.correlate_batch(
        [restart_alert, stopped_alert, oom_alert, mem_alert],
        now=1000.0,
    )

    assert len(primary) == 1
    assert primary[0].alert_name == "LinuxMemoryHigh"

    root_fp = mem_alert.compute_fingerprint()
    assert list(groups.keys()) == [root_fp]
    group: CorrelationGroup = groups[root_fp]
    assert group.server_id == "srv-01"
    assert group.root_alert_name == "LinuxMemoryHigh"
    assert group.root_domain == "vm"
    assert group.suppressed_count == 3
    assert [s.alert_name for s in group.symptoms] == [
        "ContainerOOMKilled",
        "ContainerStopped",
        "ContainerRestartLoop",
    ]
    assert group.symptoms[0].container == "api-worker"
    assert group.combined_severity == SeverityTier.CRITICAL
    assert group.window_seconds == 120
    assert "srv-01" in group.causal_chain
    assert "LinuxMemoryHigh" in group.causal_chain
    assert "ContainerOOMKilled" in group.causal_chain
    assert "ContainerStopped" in group.causal_chain
    assert "ContainerRestartLoop" in group.causal_chain


def test_staggered_four_alert_cascade_within_sliding_window() -> None:
    """4 alerts arriving separately within 120s merge into 1 unified root group."""
    correlator = AlertCorrelator(window_seconds=120)

    mem_alert = _make_alert("LinuxMemoryHigh", server_id="srv-01", severity="warning")
    oom_alert = _make_alert(
        "ContainerOOMKilled", server_id="srv-01", severity="warning", container="worker-1"
    )
    stopped_alert = _make_alert(
        "ContainerStopped", server_id="srv-01", severity="warning", container="worker-1"
    )
    restart_alert = _make_alert(
        "ContainerRestartLoop", server_id="srv-01", severity="warning", container="worker-2"
    )

    root_fp = mem_alert.compute_fingerprint()

    # t=1000: Root arrives first -> emitted for analysis
    p1, g1 = correlator.correlate_batch([mem_alert], now=1000.0)
    assert len(p1) == 1
    assert p1[0].alert_name == "LinuxMemoryHigh"
    assert g1 == {}

    # t=1025: OOM symptom arrives -> suppressed under active root, severity escalates to CRITICAL
    p2, g2 = correlator.correlate_batch([oom_alert], now=1025.0)
    assert p2 == []
    assert root_fp in g2
    assert g2[root_fp].root_alert_name == "LinuxMemoryHigh"
    assert g2[root_fp].suppressed_count == 1
    assert g2[root_fp].combined_severity == SeverityTier.CRITICAL

    # t=1050: Stopped symptom arrives -> suppressed, 2 symptoms total
    p3, g3 = correlator.correlate_batch([stopped_alert], now=1050.0)
    assert p3 == []
    assert g3[root_fp].suppressed_count == 2

    # t=1090: RestartLoop arrives -> suppressed, 3 symptoms total
    p4, g4 = correlator.correlate_batch([restart_alert], now=1090.0)
    assert p4 == []
    final_group = g4[root_fp]
    assert final_group.root_alert_name == "LinuxMemoryHigh"
    assert final_group.suppressed_count == 3
    assert [s.alert_name for s in final_group.symptoms] == [
        "ContainerOOMKilled",
        "ContainerStopped",
        "ContainerRestartLoop",
    ]
    assert final_group.combined_severity == SeverityTier.CRITICAL

    # Total primary alerts triggered across all 4 staggered webhooks is exactly 1
    assert len(p1) + len(p2) + len(p3) + len(p4) == 1


def test_staggered_symptom_first_promotes_root_when_root_arrives() -> None:
    """When container symptoms arrive before host root within window, root promotes cleanly."""
    correlator = AlertCorrelator(window_seconds=120)

    oom_alert = _make_alert("ContainerOOMKilled", server_id="srv-02", container="app")
    mem_alert = _make_alert("LinuxMemoryHigh", server_id="srv-02")

    p1, g1 = correlator.correlate_batch([oom_alert], now=2000.0)
    assert len(p1) == 1
    assert p1[0].alert_name == "ContainerOOMKilled"
    assert g1 == {}

    p2, g2 = correlator.correlate_batch([mem_alert], now=2030.0)
    assert len(p2) == 1
    assert p2[0].alert_name == "LinuxMemoryHigh"
    root_fp = mem_alert.compute_fingerprint()
    assert root_fp in g2
    assert g2[root_fp].suppressed_count == 1
    assert g2[root_fp].symptoms[0].alert_name == "ContainerOOMKilled"
    assert g2[root_fp].combined_severity == SeverityTier.CRITICAL


def test_independent_vms_and_external_ssl_are_not_merged() -> None:
    """Alerts on separate VMs and independent external SSL alerts must never merge."""
    correlator = AlertCorrelator(window_seconds=120)

    vm1_mem = _make_alert("LinuxMemoryHigh", server_id="srv-01")
    vm1_oom = _make_alert("ContainerOOMKilled", server_id="srv-01", container="api")
    vm2_cpu = _make_alert("LinuxCPUHigh", server_id="srv-02")
    ext_ssl_prober = _make_alert(
        "SSLCertExpiringWarning",
        server_id="management-ssl-prober",
        extra_labels={"endpoint": "api.infrapulse.io:443", "source": "external"},
    )
    ext_ssl_overlapping_server = _make_alert(
        "SSLCertExpired",
        server_id="srv-01",
        severity="critical",
        extra_labels={"endpoint": "portal.infrapulse.io:443", "source": "external"},
    )

    primary, groups = correlator.correlate_batch(
        [vm1_mem, vm1_oom, vm2_cpu, ext_ssl_prober, ext_ssl_overlapping_server],
        now=3000.0,
    )

    primary_names = [a.alert_name for a in primary]
    assert len(primary) == 4
    assert "LinuxMemoryHigh" in primary_names
    assert "LinuxCPUHigh" in primary_names
    assert "SSLCertExpiringWarning" in primary_names
    assert "SSLCertExpired" in primary_names
    assert "ContainerOOMKilled" not in primary_names

    # Only srv-01 has a correlation group, containing ONLY its container symptom
    assert len(groups) == 1
    group = groups[vm1_mem.compute_fingerprint()]
    assert group.server_id == "srv-01"
    assert group.suppressed_count == 1
    assert [s.alert_name for s in group.symptoms] == ["ContainerOOMKilled"]


def test_window_expiry_and_clear_helpers() -> None:
    """Expired alerts drop out of correlation; clear_host and clear_fingerprint reset state."""
    correlator = AlertCorrelator(window_seconds=120)

    mem_alert = _make_alert("LinuxMemoryHigh", server_id="srv-03")
    oom_alert = _make_alert("ContainerOOMKilled", server_id="srv-03", container="web")

    correlator.correlate_batch([mem_alert], now=100.0)
    # Arrives after 120s window has elapsed -> no longer correlated
    p_expired, g_expired = correlator.correlate_batch([oom_alert], now=250.0)
    assert len(p_expired) == 1
    assert p_expired[0].alert_name == "ContainerOOMKilled"
    assert g_expired == {}

    # Resolved alert clears fingerprint automatically
    resolved_oom = _make_alert(
        "ContainerOOMKilled",
        server_id="srv-03",
        container="web",
        status=AlertStatus.RESOLVED,
    )
    p_res, g_res = correlator.correlate_batch([resolved_oom], now=260.0)
    assert len(p_res) == 1
    assert p_res[0].status == AlertStatus.RESOLVED
    assert g_res == {}

    # clear_host clears all active alerts on host
    correlator.correlate_batch([mem_alert], now=300.0)
    correlator.clear_host("srv-03")
    p_after_clear, g_after_clear = correlator.correlate_batch([oom_alert], now=310.0)
    assert len(p_after_clear) == 1
    assert g_after_clear == {}


# ---------------------------------------------------------------------------
# Predictive Monitoring & Anomaly Early Warning Tests
# ---------------------------------------------------------------------------


def test_forecast_exhaustion_ram_critical_disk_medium_and_stable_none() -> None:
    """OLS exhaustion forecast detects ~2h CRITICAL RAM, ~12h MEDIUM Disk, ignores flat/falling."""
    base_ts = 1_700_000_000.0

    # Rising RAM: +5%/hour from 65% -> 85% over 4h => 10% left to 95% => ETA = 2.0h (CRITICAL)
    ram_points = [
        TimeSeriesPoint(timestamp=base_ts + i * 3600.0, value=65.0 + 5.0 * i)
        for i in range(5)
    ]
    ram_warn = forecast_exhaustion("srv-01", "linux_memory_usage_pct", ram_points, threshold=95.0)
    assert ram_warn is not None
    assert ram_warn.forecast_type == "exhaustion"
    assert ram_warn.severity == SeverityTier.CRITICAL
    assert ram_warn.eta_hours == pytest.approx(2.0, abs=0.05)
    assert ram_warn.slope_per_hour == pytest.approx(5.0, abs=0.05)
    assert ram_warn.r_squared == pytest.approx(1.0, abs=0.01)

    # Rising Disk: +1%/hour from 79% -> 83% over 4h => 12% left to 95% => ETA = 12.0h (MEDIUM)
    disk_points = [
        TimeSeriesPoint(timestamp=base_ts + i * 3600.0, value=79.0 + 1.0 * i)
        for i in range(5)
    ]
    disk_warn = forecast_exhaustion("srv-01", "linux_disk_usage_pct", disk_points, threshold=95.0)
    assert disk_warn is not None
    assert disk_warn.forecast_type == "exhaustion"
    assert disk_warn.severity == SeverityTier.MEDIUM
    assert disk_warn.eta_hours == pytest.approx(12.0, abs=0.05)
    assert disk_warn.recommended_action_id == "cleanup-temp-directory"

    # Slowly rising Disk: +0.5%/hour from 84% -> 86% => 9% left => ETA = 18.0h (LOW)
    slow_disk_points = [
        TimeSeriesPoint(timestamp=base_ts + i * 3600.0, value=84.0 + 0.5 * i)
        for i in range(5)
    ]
    slow_warn = forecast_exhaustion(
        "srv-01", "linux_disk_usage_pct", slow_disk_points, threshold=95.0
    )
    assert slow_warn is not None
    assert slow_warn.severity == SeverityTier.LOW
    assert slow_warn.eta_hours == pytest.approx(18.0, abs=0.05)

    # Flat series -> None
    flat_points = [
        TimeSeriesPoint(timestamp=base_ts + i * 3600.0, value=55.0)
        for i in range(5)
    ]
    assert forecast_exhaustion("srv-01", "linux_memory_usage_pct", flat_points) is None

    # Falling series -> None
    falling_points = [
        TimeSeriesPoint(timestamp=base_ts + i * 3600.0, value=85.0 - 3.0 * i)
        for i in range(5)
    ]
    assert forecast_exhaustion("srv-01", "linux_memory_usage_pct", falling_points) is None

    # Insufficient points (< 3) -> None
    assert forecast_exhaustion("srv-01", "linux_memory_usage_pct", ram_points[:2]) is None


def test_detect_hourly_spike_cpu_network_and_normal_fluctuation() -> None:
    """Detects CPU spike (88% vs 15%) and 5x network surge, suppresses normal & quiet idle noise."""
    # CPU spike: 88% vs ~15% hourly baseline
    cpu_baseline = [14.2, 15.1, 16.0, 14.8, 15.3, 14.6]
    cpu_warn = detect_hourly_spike("srv-01", "linux_cpu_usage_pct", 88.0, cpu_baseline)
    assert cpu_warn is not None
    assert cpu_warn.forecast_type == "spike"
    assert cpu_warn.severity == SeverityTier.CRITICAL
    assert cpu_warn.z_score is not None and cpu_warn.z_score >= 3.0
    assert cpu_warn.baseline_mean == pytest.approx(15.0, abs=0.1)

    # Network traffic 5x surge: 500 KB/s vs ~100 KB/s baseline
    net_baseline = [95.0, 102.0, 98.0, 105.0, 100.0]
    net_warn = detect_hourly_spike("srv-01", "linux_network_traffic_rate", 500.0, net_baseline)
    assert net_warn is not None
    assert net_warn.forecast_type == "spike"
    assert net_warn.z_score is not None and net_warn.z_score >= 3.0
    assert net_warn.baseline_mean == pytest.approx(100.0, abs=0.1)

    # Normal fluctuation -> None
    assert detect_hourly_spike("srv-01", "linux_cpu_usage_pct", 16.5, cpu_baseline) is None

    # Quiet idle zero-stdev metric (0.2% -> 1.0%) must NOT false-alarm (blocked by min_abs_delta)
    assert detect_hourly_spike("srv-01", "linux_cpu_usage_pct", 1.0, [0.2, 0.2, 0.2, 0.2]) is None

    # Constant baseline with large ratio + large absolute delta DOES trigger cleanly
    const_warn = detect_hourly_spike("srv-01", "linux_cpu_usage_pct", 85.0, [15.0, 15.0, 15.0])
    assert const_warn is not None
    assert const_warn.forecast_type == "spike"
    assert const_warn.z_score is not None and const_warn.z_score >= 3.0


def test_analyze_series_combines_exhaustion_and_spike() -> None:
    """PredictiveMonitor.analyze_series detects exhaustion and/or spikes cleanly."""
    monitor = PredictiveMonitor()
    base_ts = 1_700_000_000.0

    # Steady idle followed by sudden CPU spike
    spike_series = [
        TimeSeriesPoint(timestamp=base_ts + i * 3600.0, value=15.0 + (i % 2) * 0.5)
        for i in range(6)
    ] + [TimeSeriesPoint(timestamp=base_ts + 6 * 3600.0, value=90.0)]

    warnings = monitor.analyze_series("srv-01", "linux_cpu_usage_pct", spike_series)
    assert any(w.forecast_type == "spike" for w in warnings)


@pytest.mark.asyncio
async def test_scan_fleet_degraded_when_amp_unconfigured() -> None:
    """When amp_client is None or unconfigured, scan_fleet returns honest degraded=True report."""
    monitor_none = PredictiveMonitor(amp_client=None)
    report_none = await monitor_none.scan_fleet(lookback_hours=24)
    assert report_none.degraded is True
    assert report_none.scanned_hosts == 0
    assert report_none.warnings == []

    unconfigured_amp = AMPClient(endpoint="")
    monitor_unconf = PredictiveMonitor(amp_client=unconfigured_amp)
    report_unconf = await monitor_unconf.scan_fleet(lookback_hours=12)
    assert report_unconf.degraded is True
    assert report_unconf.lookback_hours == 12
    assert report_unconf.warnings == []


@pytest.mark.asyncio
async def test_scan_fleet_with_mocked_amp_matrix_series() -> None:
    """scan_fleet queries AMP range metrics and detects exhaustion & spikes across fleet."""
    amp = AMPClient(
        endpoint="https://aps-workspaces.ap-southeast-1.amazonaws.com/workspaces/ws-test",
        region="ap-southeast-1",
    )

    now = datetime.now(UTC)
    timestamps = [(now - timedelta(hours=6 - i)).timestamp() for i in range(7)]

    def _matrix(series_list: list[tuple[str, list[float]]]) -> dict[str, Any]:
        return {
            "status": "success",
            "data": {
                "resultType": "matrix",
                "result": [
                    {
                        "metric": {"server_id": sid},
                        "values": [[ts, str(val)] for ts, val in zip(timestamps, vals)],
                    }
                    for sid, vals in series_list
                ],
            },
        }

    async def _fake_query_range(promql: str, **kwargs: Any) -> dict[str, Any]:
        if "node_memory_MemAvailable_bytes" in promql:
            return _matrix(
                [
                    # Rising RAM: +4%/h -> 87% -> ETA = 2.0h to 95% (CRITICAL)
                    ("srv-linux-01", [63.0, 67.0, 71.0, 75.0, 79.0, 83.0, 87.0]),
                    # Healthy steady RAM
                    ("srv-linux-healthy", [40.0, 41.0, 40.5, 40.2, 40.8, 40.3, 40.4]),
                ]
            )
        if "node_filesystem_avail_bytes" in promql:
            return _matrix(
                [
                    # Rising Disk: +1%/h -> 80% -> ETA = 10.0h to 90% (MEDIUM)
                    ("srv-linux-01", [74.0, 75.0, 76.0, 77.0, 78.0, 79.0, 80.0]),
                ]
            )
        if "node_cpu_seconds_total" in promql:
            return _matrix(
                [
                    # CPU Spike: 15% baseline -> 89%
                    ("srv-linux-02", [14.5, 15.2, 15.0, 14.8, 15.4, 15.1, 89.0]),
                ]
            )
        if "node_network_receive_bytes_total" in promql:
            return _matrix(
                [
                    # Network 5x surge: ~1000 B/s -> 5500 B/s
                    ("srv-linux-02", [980.0, 1020.0, 1005.0, 995.0, 1010.0, 990.0, 5500.0]),
                ]
            )
        return _matrix([])

    amp.query_range = AsyncMock(side_effect=_fake_query_range)  # type: ignore[method-assign]

    monitor = PredictiveMonitor(amp_client=amp)
    report = await monitor.scan_fleet(lookback_hours=24)

    assert report.degraded is False
    assert report.scanned_hosts == 3  # srv-linux-01, srv-linux-healthy, srv-linux-02
    assert len(report.warnings) == 4

    by_key = {(w.server_id, w.metric): w for w in report.warnings}
    assert by_key[("srv-linux-01", "linux_memory_usage_pct")].forecast_type == "exhaustion"
    assert by_key[("srv-linux-01", "linux_memory_usage_pct")].severity == SeverityTier.CRITICAL
    assert by_key[("srv-linux-01", "linux_disk_usage_pct")].forecast_type == "exhaustion"
    assert by_key[("srv-linux-01", "linux_disk_usage_pct")].severity == SeverityTier.MEDIUM
    assert by_key[("srv-linux-02", "linux_cpu_usage_pct")].forecast_type == "spike"
    assert by_key[("srv-linux-02", "linux_network_traffic_rate")].forecast_type == "spike"
    assert all(w.server_id != "srv-linux-healthy" for w in report.warnings)


@pytest.mark.asyncio
async def test_scan_fleet_handles_amp_query_errors_gracefully() -> None:
    """AMP query failures set degraded=True without raising unhandled exceptions."""
    amp = AMPClient(
        endpoint="https://aps-workspaces.ap-southeast-1.amazonaws.com/workspaces/ws-test",
    )
    amp.query_range = AsyncMock(side_effect=AMPQueryError("AMP timeout"))  # type: ignore[method-assign]

    monitor = PredictiveMonitor(amp_client=amp)
    report = await monitor.scan_fleet(lookback_hours=24)

    assert report.degraded is True
    assert report.scanned_hosts == 0
    assert report.warnings == []
    assert "failed" in report.summary
