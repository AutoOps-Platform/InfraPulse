"""Unit tests for InfraPulse Container Lambda load-tester (k6 + Locust)."""

from __future__ import annotations

import io
import json
from pathlib import Path
from typing import Any

import pytest

from app.handler import execute_load_worker, validate_target_url
from app.normalizer import (
    extract_k6_status_counts,
    normalize_k6_summary,
    normalize_locust_csv,
)


class _FakeS3:
    def __init__(self, initial: dict[str, bytes] | None = None) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}
        for k, v in (initial or {}).items():
            self.objects[("test-bucket", k)] = v

    def get_object(self, Bucket: str, Key: str) -> dict[str, Any]:
        return {"Body": io.BytesIO(self.objects[(Bucket, Key)])}

    def put_object(self, Bucket: str, Key: str, Body: bytes, **_kwargs: Any) -> dict[str, Any]:
        self.objects[(Bucket, Key)] = Body
        return {"ResponseMetadata": {"HTTPStatusCode": 200}}

    def head_object(self, Bucket: str, Key: str) -> dict[str, Any]:
        if (Bucket, Key) not in self.objects:
            raise FileNotFoundError(Key)
        return {"ContentLength": len(self.objects[(Bucket, Key)])}


def test_validate_target_url_blocks_ssrf_and_accepts_public_https() -> None:
    origin, path = validate_target_url("https://example.com/api/health?foo=1")
    assert origin == "https://example.com"
    assert path == "/api/health?foo=1"

    for bad in [
        "http://169.254.169.254/latest/meta-data/",
        "http://127.0.0.1:3001/api/v1/servers",
        "http://localhost:8001/health/live",
        "ftp://example.com/file",
    ]:
        with pytest.raises(ValueError):
            validate_target_url(bad)


def test_normalize_k6_summary_and_status_stream(tmp_path: Path) -> None:
    ndjson = tmp_path / "samples.ndjson"
    ndjson.write_text(
        "\n".join(
            [
                json.dumps({"type": "Point", "metric": "http_reqs", "data": {"tags": {"status": "200"}}}),
                json.dumps({"type": "Point", "metric": "http_reqs", "data": {"tags": {"status": "200"}}}),
                json.dumps({"type": "Point", "metric": "http_reqs", "data": {"tags": {"status": "503"}}}),
                json.dumps({"type": "Point", "metric": "http_req_duration", "data": {"value": 12.3}}),
            ]
        ),
        encoding="utf-8",
    )
    counts, truncated = extract_k6_status_counts(ndjson)
    assert counts == {"200": 2, "503": 1}
    assert truncated is False

    summary = {
        "metrics": {
            "http_reqs": {"count": 300, "rate": 30.0},
            "http_req_failed": {"passes": 15, "fails": 285, "value": 0.05},
            "http_req_duration": {"avg": 42.5, "med": 35.0, "p(90)": 80.1, "p(95)": 110.2, "max": 240.0},
            "checks": {"passes": 285, "fails": 15},
            "vus_max": {"value": 25},
            "iterations": {"count": 300},
        }
    }
    res = normalize_k6_summary(
        summary,
        run_id="run-1",
        worker_index=0,
        requested_concurrency=25,
        status="COMPLETED",
        started_at="2026-12-05T15:00:00Z",
        finished_at="2026-12-05T15:00:10Z",
        duration_ms=10_000.0,
        status_counts=counts,
    )
    assert res["engine"] == "k6"
    assert res["traffic"]["requestCount"] == 300
    assert res["traffic"]["throughputRps"] == 30.0
    assert res["successFailure"]["successfulRequests"] == 285
    assert res["successFailure"]["failedRequests"] == 15
    assert res["successFailure"]["errorRate"] == 0.05
    assert res["latency"]["p95Ms"] == 110.2
    assert res["http"]["http2xx"] == 2
    assert res["http"]["http5xx"] == 1


def test_normalize_locust_csv() -> None:
    csv_text = (
        "Type,Name,Request Count,Failure Count,Median Response Time,Average Response Time,"
        "Min Response Time,Max Response Time,Average Content Size,Requests/s,Failures/s,"
        "50%,66%,75%,80%,90%,95%,98%,99%,99.9%,99.99%,100%\n"
        "GET,/,200,4,25,31.4,5,190,1200,20.0,0.4,25,30,35,40,60,85,120,160,190,190,190\n"
        ",Aggregated,200,4,25,31.4,5,190,1200,20.0,0.4,25,30,35,40,60,85,120,160,190,190,190\n"
    )
    res = normalize_locust_csv(
        csv_text,
        run_id="run-2",
        worker_index=1,
        requested_concurrency=20,
        status="COMPLETED",
        started_at="2026-12-05T15:00:00Z",
        finished_at="2026-12-05T15:00:10Z",
        duration_ms=10_000.0,
    )
    assert res["engine"] == "locust"
    assert res["traffic"]["requestCount"] == 200
    assert res["successFailure"]["failedRequests"] == 4
    assert res["successFailure"]["errorRate"] == 0.02
    assert res["latency"]["p95Ms"] == 85.0
    assert res["latency"]["p99Ms"] == 160.0


def test_execute_load_worker_k6_uploads_normalized_result(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    s3 = _FakeS3({"runs/r1/script.js": b"export default function () {}"})

    def fake_run(cmd: list[str], **kwargs: Any) -> tuple[int, str, bool, bool]:
        assert cmd[0] == "k6"
        cwd = kwargs["cwd"]
        (cwd / "summary.json").write_text(
            json.dumps(
                {
                    "metrics": {
                        "http_reqs": {"count": 120, "rate": 24.0},
                        "http_req_failed": {"passes": 0, "fails": 120},
                        "http_req_duration": {"avg": 18.2, "med": 15.0, "p(90)": 28.0, "p(95)": 33.5, "max": 70.0},
                        "checks": {"passes": 120, "fails": 0},
                        "vus_max": {"value": 10},
                        "iterations": {"count": 120},
                    }
                }
            ),
            encoding="utf-8",
        )
        (cwd / "samples.ndjson").write_text(
            json.dumps({"type": "Point", "metric": "http_reqs", "data": {"tags": {"status": "200"}}}) + "\n",
            encoding="utf-8",
        )
        return (0, "ok", False, False)

    monkeypatch.setattr("app.handler._run_with_cancel_watch", fake_run)
    monkeypatch.setattr("app.handler.validate_target_url", lambda url: ("https://demo.example.com", "/"))

    res = execute_load_worker(
        {
            "runId": "r1",
            "workerIndex": 0,
            "engine": "k6",
            "targetUrl": "https://demo.example.com/",
            "concurrency": 10,
            "durationSeconds": 5,
            "bucket": "test-bucket",
            "scriptKey": "runs/r1/script.js",
            "resultKey": "runs/r1/workers/worker-0.json",
        },
        s3_client=s3,
        work_dir=tmp_path / "work",
    )
    assert res["status"] == "COMPLETED"
    assert res["traffic"]["requestCount"] == 120
    uploaded = json.loads(s3.objects[("test-bucket", "runs/r1/workers/worker-0.json")].decode("utf-8"))
    assert uploaded["latency"]["p95Ms"] == 33.5
    assert uploaded["http"]["http2xx"] == 1
