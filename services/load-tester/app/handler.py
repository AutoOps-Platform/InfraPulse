"""AWS Container Lambda handler for InfraPulse distributed load testing (k6 + Locust)."""

from __future__ import annotations

import ipaddress
import json
import os
import shutil
import signal
import socket
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import boto3
from botocore.exceptions import ClientError

from app.normalizer import (
    extract_k6_status_counts,
    normalize_k6_summary,
    normalize_locust_csv,
)
from app.templates import default_script_for_engine

MAX_WORKER_CONCURRENCY = 500
MAX_DURATION_SECONDS = 780  # Safe margin under Lambda's 900s hard timeout
CANCEL_POLL_INTERVAL_SECONDS = 5.0
WORK_DIR = Path("/tmp/cloud-test")

_BLOCKED_HOSTNAMES = frozenset(
    {
        "localhost",
        "metadata.google.internal",
        "metadata.aws.internal",
    }
)


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def validate_target_url(target_url: str) -> tuple[str, str]:
    """Validate target URL scheme and reject link-local/loopback metadata targets (SSRF guard)."""
    raw = (target_url or "").strip()
    parsed = urlparse(raw)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("targetUrl must be a valid http:// or https:// URL.")
    host = parsed.hostname.strip().lower()
    if host in _BLOCKED_HOSTNAMES or host.endswith(".localhost"):
        raise ValueError(f"Blocked target host: {host}")
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_loopback or ip.is_link_local or ip.is_unspecified or ip.is_multicast:
            raise ValueError(f"Blocked target IP address: {host}")
    except ValueError as exc:
        # Not an IP literal; resolve DNS best-effort to block loopback/link-local aliases
        if "Blocked target" in str(exc):
            raise
        try:
            infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80))
            for _, _, _, _, sockaddr in infos:
                resolved_ip = ipaddress.ip_address(sockaddr[0])
                if (
                    resolved_ip.is_loopback
                    or resolved_ip.is_link_local
                    or resolved_ip.is_unspecified
                    or resolved_ip.is_multicast
                ):
                    raise ValueError(f"Target host '{host}' resolves to a blocked address.")
        except socket.gaierror:
            # Allow k6/locust to report DNS error cleanly in test metrics
            pass

    origin = f"{parsed.scheme}://{parsed.netloc}"
    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"
    return origin, path


def _s3_key_exists(s3_client: Any, bucket: str, key: str) -> bool:
    try:
        s3_client.head_object(Bucket=bucket, Key=key)
        return True
    except ClientError as exc:
        code = str((exc.response.get("Error") or {}).get("Code") or "")
        if code in {"404", "NoSuchKey", "NotFound"}:
            return False
        return False
    except Exception:
        return False


def _upload_json(s3_client: Any, bucket: str, key: str, payload: dict[str, Any]) -> None:
    s3_client.put_object(
        Bucket=bucket,
        Key=key,
        Body=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        ContentType="application/json",
    )


def _run_with_cancel_watch(
    cmd: list[str],
    *,
    env: dict[str, str],
    cwd: Path,
    timeout_seconds: int,
    s3_client: Any,
    bucket: str,
    cancel_key: str | None,
) -> tuple[int, str, bool, bool]:
    """Execute load-test subprocess while polling S3 for an optional cancel marker."""
    proc = subprocess.Popen(
        cmd,
        cwd=str(cwd),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    cancelled = threading.Event()
    stop_watcher = threading.Event()

    def _watch_cancel() -> None:
        if not cancel_key:
            return
        while not stop_watcher.wait(CANCEL_POLL_INTERVAL_SECONDS):
            if proc.poll() is not None:
                return
            if _s3_key_exists(s3_client, bucket, cancel_key):
                cancelled.set()
                try:
                    proc.send_signal(signal.SIGINT)
                except OSError:
                    pass
                return

    watcher = threading.Thread(target=_watch_cancel, daemon=True)
    watcher.start()

    timed_out = False
    output = ""
    try:
        output, _ = proc.communicate(timeout=timeout_seconds)
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            proc.send_signal(signal.SIGINT)
            output, _ = proc.communicate(timeout=15)
        except Exception:
            proc.kill()
            output, _ = proc.communicate()
    finally:
        stop_watcher.set()
        watcher.join(timeout=1.0)

    return proc.returncode or 0, output[-2000:], cancelled.is_set(), timed_out


def execute_load_worker(
    event: dict[str, Any],
    *,
    s3_client: Any | None = None,
    work_dir: Path = WORK_DIR,
) -> dict[str, Any]:
    """Core testable worker execution routine invoked by `lambda_handler`."""
    run_id = str(event.get("runId") or "").strip()
    engine = str(event.get("engine") or "k6").strip().lower()
    worker_index = int(event.get("workerIndex", 0))
    concurrency = int(event.get("concurrency", 10))
    duration_seconds = int(event.get("durationSeconds", 30))
    ramp_up_seconds = max(0, int(event.get("rampUpSeconds", 0)))
    target_url = str(event.get("targetUrl") or "").strip()
    bucket = str(event.get("bucket") or os.environ.get("LOAD_TEST_BUCKET") or "").strip()
    script_key = str(event.get("scriptKey") or "").strip() or None
    result_key = str(event.get("resultKey") or f"runs/{run_id}/workers/worker-{worker_index}.json").strip()
    cancel_key = str(event.get("cancelKey") or f"runs/{run_id}/cancel").strip()

    if not run_id:
        raise ValueError("runId is required.")
    if engine not in {"k6", "locust"}:
        raise ValueError(f"Unsupported engine '{engine}'; expected 'k6' or 'locust'.")
    if concurrency < 1 or concurrency > MAX_WORKER_CONCURRENCY:
        raise ValueError(f"concurrency must be between 1 and {MAX_WORKER_CONCURRENCY}.")
    if duration_seconds < 1 or duration_seconds > MAX_DURATION_SECONDS:
        raise ValueError(f"durationSeconds must be between 1 and {MAX_DURATION_SECONDS}.")
    if not bucket:
        raise ValueError("S3 bucket is required.")

    s3 = s3_client or boto3.client("s3")
    started_at = _utc_now_iso()
    started_perf = time.perf_counter()

    # Clean warm Lambda /tmp workspace before every run
    shutil.rmtree(work_dir, ignore_errors=True)
    work_dir.mkdir(parents=True, exist_ok=True)

    try:
        origin, target_path = validate_target_url(target_url)

        if script_key:
            obj = s3.get_object(Bucket=bucket, Key=script_key)
            script_text = obj["Body"].read().decode("utf-8")
        else:
            script_text = default_script_for_engine(engine)

        base_env = dict(os.environ)
        base_env["HOME"] = "/tmp"
        base_env["TARGET_URL"] = target_url
        base_env["TARGET_ORIGIN"] = origin
        base_env["TARGET_PATH"] = target_path
        subprocess_timeout = min(MAX_DURATION_SECONDS + 60, duration_seconds + ramp_up_seconds + 60)

        if engine == "k6":
            script_path = work_dir / "script.js"
            summary_path = work_dir / "summary.json"
            ndjson_path = work_dir / "samples.ndjson"
            script_path.write_text(script_text, encoding="utf-8")

            cmd = [
                "k6",
                "run",
                "--no-color",
                "--vus",
                str(concurrency),
                "--duration",
                f"{duration_seconds}s",
                "--summary-export",
                str(summary_path),
                "--out",
                f"json={ndjson_path}",
                str(script_path),
            ]
            exit_code, output, was_cancelled, was_timed_out = _run_with_cancel_watch(
                cmd,
                env=base_env,
                cwd=work_dir,
                timeout_seconds=subprocess_timeout,
                s3_client=s3,
                bucket=bucket,
                cancel_key=cancel_key,
            )
            finished_at = _utc_now_iso()
            duration_ms = (time.perf_counter() - started_perf) * 1000.0

            summary_data = (
                json.loads(summary_path.read_text(encoding="utf-8"))
                if summary_path.is_file()
                else {}
            )
            status_counts, truncated = extract_k6_status_counts(ndjson_path)

            if was_cancelled:
                final_status = "CANCELLED"
                err_msg = "Cancelled via S3 cancel marker."
            elif was_timed_out:
                final_status = "TIMED_OUT"
                err_msg = "Worker execution exceeded timeout."
            elif exit_code in (0, 99) and summary_path.is_file():
                # k6 exit code 99 indicates threshold failure while run still produced complete summary
                final_status = "COMPLETED"
                err_msg = None
            else:
                final_status = "FAILED"
                err_msg = f"k6 exited with code {exit_code}: {output[-400:]}"

            result = normalize_k6_summary(
                summary_data,
                run_id=run_id,
                worker_index=worker_index,
                requested_concurrency=concurrency,
                status=final_status,
                started_at=started_at,
                finished_at=finished_at,
                duration_ms=duration_ms,
                status_counts=status_counts,
                status_truncated=truncated,
                error_message=err_msg,
            )
        else:
            script_path = work_dir / "locustfile.py"
            csv_prefix = work_dir / "locust"
            stats_csv_path = work_dir / "locust_stats.csv"
            script_path.write_text(script_text, encoding="utf-8")

            spawn_rate = (
                max(1, int(round(concurrency / max(1, ramp_up_seconds))))
                if ramp_up_seconds > 0
                else max(1, concurrency)
            )
            cmd = [
                "locust",
                "-f",
                str(script_path),
                "--headless",
                "--users",
                str(concurrency),
                "--spawn-rate",
                str(spawn_rate),
                "--run-time",
                f"{duration_seconds}s",
                "--host",
                origin,
                "--csv",
                str(csv_prefix),
                "--exit-code-on-error",
                "0",
            ]
            exit_code, output, was_cancelled, was_timed_out = _run_with_cancel_watch(
                cmd,
                env=base_env,
                cwd=work_dir,
                timeout_seconds=subprocess_timeout,
                s3_client=s3,
                bucket=bucket,
                cancel_key=cancel_key,
            )
            finished_at = _utc_now_iso()
            duration_ms = (time.perf_counter() - started_perf) * 1000.0
            stats_csv_text = (
                stats_csv_path.read_text(encoding="utf-8") if stats_csv_path.is_file() else ""
            )

            if was_cancelled:
                final_status = "CANCELLED"
                err_msg = "Cancelled via S3 cancel marker."
            elif was_timed_out:
                final_status = "TIMED_OUT"
                err_msg = "Worker execution exceeded timeout."
            elif exit_code == 0 and stats_csv_path.is_file():
                final_status = "COMPLETED"
                err_msg = None
            else:
                final_status = "FAILED"
                err_msg = f"locust exited with code {exit_code}: {output[-400:]}"

            result = normalize_locust_csv(
                stats_csv_text,
                run_id=run_id,
                worker_index=worker_index,
                requested_concurrency=concurrency,
                status=final_status,
                started_at=started_at,
                finished_at=finished_at,
                duration_ms=duration_ms,
                error_message=err_msg,
            )

        _upload_json(s3, bucket, result_key, result)
        return result
    except Exception as exc:
        finished_at = _utc_now_iso()
        duration_ms = (time.perf_counter() - started_perf) * 1000.0
        failed_result = {
            "runId": run_id,
            "workerIndex": worker_index,
            "engine": engine,
            "status": "FAILED",
            "completeness": "partial",
            "startedAt": started_at,
            "finishedAt": finished_at,
            "durationMs": round(max(0.0, duration_ms), 2),
            "errorMessage": str(exc)[:500],
            "load": {
                "requestedConcurrency": concurrency,
                "achievedConcurrency": 0,
                "iterations": 0,
            },
            "traffic": {"requestCount": 0, "throughputRps": 0.0},
            "successFailure": {
                "successfulRequests": 0,
                "failedRequests": 0,
                "successRate": 0.0,
                "errorRate": 1.0,
            },
            "latency": {
                "averageMs": None,
                "p50Ms": None,
                "p90Ms": None,
                "p95Ms": None,
                "p99Ms": None,
                "maxMs": None,
            },
            "http": {
                "statusDistribution": None,
                "http2xx": None,
                "http3xx": None,
                "http4xx": None,
                "http5xx": None,
            },
            "checks": {"passed": 0, "failed": 0, "passRate": None},
            "meta": {"statusSamplesTruncated": False},
        }
        try:
            _upload_json(s3, bucket, result_key, failed_result)
        except Exception:
            pass
        return failed_result
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


def lambda_handler(event: dict[str, Any], _context: Any = None) -> dict[str, Any]:
    """AWS Lambda entrypoint."""
    return execute_load_worker(event)
