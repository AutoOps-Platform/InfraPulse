"""Lightweight pure-Python AWS SSM Parameter Store reader for AIOps runtime settings.

Reuses the SigV4 signer and ECS Task Role credential resolver from `amp_client.py`
so `aiops-server` loads persisted SSM settings on cold start without requiring `boto3`.
"""

from __future__ import annotations

import json
import logging
from typing import Any

import httpx

from app.config import AIOpsSettings
from app.tools.amp_client import AMPClient, sign_sigv4

logger = logging.getLogger(__name__)


async def fetch_ssm_parameter(
    settings: AIOpsSettings,
    parameter_name: str,
    *,
    with_decryption: bool = False,
    http_client: httpx.AsyncClient | None = None,
) -> str | None:
    """Fetch a single AWS SSM parameter value using SigV4, returning None if unavailable."""
    name = (parameter_name or "").strip()
    if not name:
        return None

    amp_helper = AMPClient(settings, http_client=http_client)
    if not amp_helper.has_credentials:
        return None

    region = (settings.AWS_REGION or "ap-southeast-1").strip() or "ap-southeast-1"
    url = f"https://ssm.{region}.amazonaws.com/"
    payload = json.dumps({"Name": name, "WithDecryption": with_decryption})

    owns_client = http_client is None
    client = http_client or httpx.AsyncClient(timeout=5.0)
    try:
        creds = await amp_helper._resolve_credentials(client)
        if creds is None:
            return None
        headers = sign_sigv4(
            method="POST",
            url=url,
            region=region,
            service="ssm",
            body=payload,
            content_type="application/x-amz-json-1.1",
            credentials=creds,
            extra_headers={"X-Amz-Target": "AmazonSSM.GetParameter"},
        )
        resp = await client.post(url, content=payload.encode("utf-8"), headers=headers)
        if resp.status_code != 200:
            return None
        body = resp.json()
        param = body.get("Parameter")
        if isinstance(param, dict) and isinstance(param.get("Value"), str):
            return param["Value"]
        return None
    except (httpx.HTTPError, ValueError, RuntimeError) as exc:
        logger.debug("Skipping SSM runtime setting fetch for %s: %s", name, exc)
        return None
    finally:
        if owns_client:
            await client.aclose()


async def load_runtime_overrides_from_ssm(
    settings: AIOpsSettings,
    *,
    http_client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Load persisted Tab 1 + Tab 2 runtime settings from AWS SSM on startup."""
    overrides: dict[str, Any] = {}

    runtime_param = (settings.AIOPS_RUNTIME_SETTINGS_PARAM or "").strip()
    if runtime_param:
        raw_json = await fetch_ssm_parameter(
            settings,
            runtime_param,
            with_decryption=False,
            http_client=http_client,
        )
        if raw_json:
            try:
                parsed = json.loads(raw_json)
                if isinstance(parsed, dict):
                    overrides.update(parsed)
            except ValueError:
                logger.warning("Ignoring malformed JSON in SSM parameter %s", runtime_param)

    chat_id_param = (settings.AIOPS_TELEGRAM_CHAT_ID_PARAM or "").strip()
    if chat_id_param:
        raw_chat_id = await fetch_ssm_parameter(
            settings,
            chat_id_param,
            with_decryption=True,
            http_client=http_client,
        )
        if raw_chat_id is not None and raw_chat_id.strip():
            overrides["telegram_admin_chat_id"] = raw_chat_id.strip()

    return overrides
