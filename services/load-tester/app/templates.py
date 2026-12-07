"""Default k6 and Locust load-test scripts used when no custom script is supplied."""

from __future__ import annotations

DEFAULT_K6_SCRIPT = """import http from 'k6/http';
import { check, sleep } from 'k6';

export const options = {
  insecureSkipTLSVerify: false,
};

export default function () {
  const target = __ENV.TARGET_URL;
  const res = http.get(target, { timeout: '15s' });
  check(res, {
    'status is 2xx or 3xx': (r) => r.status >= 200 && r.status < 400,
  });
  sleep(0.2);
}
"""

DEFAULT_LOCUST_SCRIPT = """import os
from locust import HttpUser, task, between


class InfraPulseUser(HttpUser):
    wait_time = between(0.1, 0.4)

    @task
    def get_root(self):
        path = os.environ.get("TARGET_PATH", "/")
        with self.client.get(path, catch_response=True, timeout=15) as resp:
            if 200 <= resp.status_code < 400:
                resp.success()
            else:
                resp.failure(f"HTTP {resp.status_code}")
"""


def default_script_for_engine(engine: str) -> str:
    if engine == "k6":
        return DEFAULT_K6_SCRIPT
    if engine == "locust":
        return DEFAULT_LOCUST_SCRIPT
    raise ValueError(f"Unsupported load engine: {engine}")
