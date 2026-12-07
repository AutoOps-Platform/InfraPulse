"""Normalizers converting raw k6 JSON and Locust CSV outputs into InfraPulse's unified worker schema.

Mirrors the metric semantics of `cloud-test` (`NormalizedTestResult`) so multi-worker
results can be deterministically merged inside management-backend.
"""

from __future__ import annotations

import csv
import io
import json
from pathlib import Path
from typing import Any


def _safe_float(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if num != num or num in (float("inf"), float("-inf")):
        return None
    return num


def _safe_int(value: Any) -> int | None:
    num = _safe_float(value)
    if num is None:
        return None
    return int(round(num))


def _bucket_http_statuses(status_distribution: dict[str, int] | None) -> dict[str, Any]:
    if not status_distribution:
        return {
            "statusDistribution": None,
            "http2xx": None,
            "http3xx": None,
            "http4xx": None,
            "http5xx": None,
        }
    h2 = h3 = h4 = h5 = 0
    clean: dict[str, int] = {}
    for raw_code, raw_count in status_distribution.items():
        count = max(0, int(raw_count))
        code_str = str(raw_code).strip()
        if not code_str or count == 0:
            continue
        clean[code_str] = clean.get(code_str, 0) + count
        if code_str.isdigit():
            code = int(code_str)
            if 200 <= code < 300:
                h2 += count
            elif 300 <= code < 400:
                h3 += count
            elif 400 <= code < 500:
                h4 += count
            elif 500 <= code < 600:
                h5 += count
    return {
        "statusDistribution": clean or None,
        "http2xx": h2,
        "http3xx": h3,
        "http4xx": h4,
        "http5xx": h5,
    }


def extract_k6_status_counts(ndjson_path: Path, max_lines: int = 200_000) -> tuple[dict[str, int], bool]:
    """Stream k6 `--out json=...` NDJSON line-by-line to count HTTP status codes without OOM."""
    counts: dict[str, int] = {}
    truncated = False
    if not ndjson_path.is_file():
        return counts, False

    seen = 0
    with ndjson_path.open("r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            if seen >= max_lines:
                truncated = True
                break
            if '"http_reqs"' not in line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if obj.get("type") != "Point" or obj.get("metric") != "http_reqs":
                continue
            seen += 1
            tags = (obj.get("data") or {}).get("tags") or {}
            status = tags.get("status")
            if status is not None and str(status).strip() != "":
                key = str(status).strip()
                counts[key] = counts.get(key, 0) + 1
    return counts, truncated


def normalize_k6_summary(
    summary: dict[str, Any],
    *,
    run_id: str,
    worker_index: int,
    requested_concurrency: int,
    status: str,
    started_at: str,
    finished_at: str,
    duration_ms: float,
    status_counts: dict[str, int] | None = None,
    status_truncated: bool = False,
    error_message: str | None = None,
) -> dict[str, Any]:
    """Normalize k6 `--summary-export` JSON + streamed status counts into worker result JSON."""
    metrics = summary.get("metrics") if isinstance(summary.get("metrics"), dict) else {}

    def _m(name: str) -> dict[str, Any]:
        entry = metrics.get(name)
        if not isinstance(entry, dict):
            return {}
        # k6 summary-export may put values at top-level or under `.values`
        nested = entry.get("values")
        return nested if isinstance(nested, dict) else entry

    http_reqs = _m("http_reqs")
    http_failed = _m("http_req_failed")
    http_dur = _m("http_req_duration")
    checks = _m("checks")
    vus_max = _m("vus_max")
    iterations = _m("iterations")

    request_count = _safe_int(http_reqs.get("count"))
    throughput_rps = _safe_float(http_reqs.get("rate"))

    failed_requests = _safe_int(http_failed.get("passes"))
    passed_http = _safe_int(http_failed.get("fails"))
    if failed_requests is None and request_count is not None:
        fail_rate = _safe_float(http_failed.get("value"))
        if fail_rate is None:
            fail_rate = _safe_float(http_failed.get("rate"))
        if fail_rate is not None:
            failed_requests = int(round(request_count * fail_rate))

    if request_count is not None and failed_requests is not None:
        successful_requests = max(0, request_count - failed_requests)
    elif passed_http is not None:
        successful_requests = passed_http
    else:
        successful_requests = None

    if request_count and request_count > 0 and failed_requests is not None:
        error_rate = round(failed_requests / request_count, 6)
        success_rate = round(max(0.0, 1.0 - error_rate), 6)
    elif request_count == 0:
        error_rate = 0.0
        success_rate = 1.0
    else:
        error_rate = None
        success_rate = None

    checks_passed = _safe_int(checks.get("passes"))
    checks_failed = _safe_int(checks.get("fails"))
    checks_total = (checks_passed or 0) + (checks_failed or 0)
    checks_pass_rate = (
        round((checks_passed or 0) / checks_total, 6)
        if checks_total > 0 and checks_passed is not None
        else None
    )

    return {
        "runId": run_id,
        "workerIndex": worker_index,
        "engine": "k6",
        "status": status,
        "completeness": "complete" if status == "COMPLETED" else "partial",
        "startedAt": started_at,
        "finishedAt": finished_at,
        "durationMs": round(max(0.0, duration_ms), 2),
        "errorMessage": error_message,
        "load": {
            "requestedConcurrency": requested_concurrency,
            "achievedConcurrency": _safe_int(vus_max.get("max"))
            or _safe_int(vus_max.get("value"))
            or requested_concurrency,
            "iterations": _safe_int(iterations.get("count")),
        },
        "traffic": {
            "requestCount": request_count,
            "throughputRps": round(throughput_rps, 3) if throughput_rps is not None else None,
        },
        "successFailure": {
            "successfulRequests": successful_requests,
            "failedRequests": failed_requests,
            "successRate": success_rate,
            "errorRate": error_rate,
        },
        "latency": {
            "averageMs": _safe_float(http_dur.get("avg")),
            "p50Ms": _safe_float(http_dur.get("med")) or _safe_float(http_dur.get("p(50)")),
            "p90Ms": _safe_float(http_dur.get("p(90)")),
            "p95Ms": _safe_float(http_dur.get("p(95)")),
            "p99Ms": _safe_float(http_dur.get("p(99)")),
            "maxMs": _safe_float(http_dur.get("max")),
        },
        "http": _bucket_http_statuses(status_counts),
        "checks": {
            "passed": checks_passed,
            "failed": checks_failed,
            "passRate": checks_pass_rate,
        },
        "meta": {
            "statusSamplesTruncated": status_truncated,
        },
    }


def normalize_locust_csv(
    stats_csv_text: str,
    *,
    run_id: str,
    worker_index: int,
    requested_concurrency: int,
    status: str,
    started_at: str,
    finished_at: str,
    duration_ms: float,
    status_counts: dict[str, int] | None = None,
    error_message: str | None = None,
) -> dict[str, Any]:
    """Normalize Locust `--csv` stats CSV (`Aggregated` row) into worker result JSON."""
    reader = csv.DictReader(io.StringIO(stats_csv_text.strip()))
    rows = list(reader)
    agg = next((r for r in rows if (r.get("Name") or "").strip().lower() == "aggregated"), None)
    if agg is None and rows:
        agg = rows[-1]
    agg = agg or {}

    request_count = _safe_int(agg.get("Request Count"))
    failed_requests = _safe_int(agg.get("Failure Count"))
    throughput_rps = _safe_float(agg.get("Requests/s"))

    if request_count is not None and failed_requests is not None:
        successful_requests = max(0, request_count - failed_requests)
    else:
        successful_requests = None

    if request_count and request_count > 0 and failed_requests is not None:
        error_rate = round(failed_requests / request_count, 6)
        success_rate = round(max(0.0, 1.0 - error_rate), 6)
    elif request_count == 0:
        error_rate = 0.0
        success_rate = 1.0
    else:
        error_rate = None
        success_rate = None

    return {
        "runId": run_id,
        "workerIndex": worker_index,
        "engine": "locust",
        "status": status,
        "completeness": "complete" if status == "COMPLETED" else "partial",
        "startedAt": started_at,
        "finishedAt": finished_at,
        "durationMs": round(max(0.0, duration_ms), 2),
        "errorMessage": error_message,
        "load": {
            "requestedConcurrency": requested_concurrency,
            "achievedConcurrency": requested_concurrency,
            "iterations": request_count,
        },
        "traffic": {
            "requestCount": request_count,
            "throughputRps": round(throughput_rps, 3) if throughput_rps is not None else None,
        },
        "successFailure": {
            "successfulRequests": successful_requests,
            "failedRequests": failed_requests,
            "successRate": success_rate,
            "errorRate": error_rate,
        },
        "latency": {
            "averageMs": _safe_float(agg.get("Average Response Time")),
            "p50Ms": _safe_float(agg.get("50%")) or _safe_float(agg.get("Median Response Time")),
            "p90Ms": _safe_float(agg.get("90%")),
            "p95Ms": _safe_float(agg.get("95%")),
            "p99Ms": _safe_float(agg.get("99%")),
            "maxMs": _safe_float(agg.get("Max Response Time")),
        },
        "http": _bucket_http_statuses(status_counts),
        "checks": {
            "passed": successful_requests,
            "failed": failed_requests,
            "passRate": success_rate,
        },
        "meta": {
            "statusSamplesTruncated": False,
        },
    }
