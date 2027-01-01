"""Proxy chat completions to an OpenAI-compatible upstream."""

from __future__ import annotations

import logging
import re
from typing import Any

import httpx

from config import Settings
from services.http_client import (
    ResponseTooLargeError,
    get_concurrency_semaphore,
    get_shared_client,
    read_response_bytes_bounded,
)
from services.security import (
    UnsafeUpstreamError,
    deny_private_ctx,
    validate_upstream_base_url,
    validate_upstream_base_url_async,
)

log = logging.getLogger("wechat-ai-tools.llm")

_SECRET_RE = re.compile(r"(Bearer\s+\S+|sk-[A-Za-z0-9_\-]{8,})", re.IGNORECASE)


def _scrub_error_text(text: str) -> str:
    return _SECRET_RE.sub("[REDACTED]", text or "")[:200]


class UpstreamLlmError(RuntimeError):
    def __init__(self, message: str, *, status_code: int = 502):
        super().__init__(message)
        self.status_code = status_code


def _extract_upstream_params(
    body: dict[str, Any],
    settings: Settings,
) -> tuple[str, str, str, bool]:
    """Return (raw_base, api_key, model, is_request_mode)."""
    upstream = body.get("upstream")
    model_from_body = body.get("model")

    if isinstance(upstream, dict) and settings.allow_request_upstream:
        base = str(upstream.get("base_url") or upstream.get("baseUrl") or "").strip()
        key = str(upstream.get("api_key") or upstream.get("apiKey") or "").strip()
        model = str(
            upstream.get("model")
            or model_from_body
            or settings.upstream_llm_model
            or ""
        ).strip()
        if not base or not key:
            raise UpstreamLlmError(
                "upstream.base_url and upstream.api_key are required",
                status_code=400,
            )
        if not model:
            raise UpstreamLlmError("model is required", status_code=400)
        return base, key, model, True

    if isinstance(upstream, dict) and not settings.allow_request_upstream:
        raise UpstreamLlmError(
            "per-request upstream is disabled on this tools instance",
            status_code=403,
        )

    base = (settings.upstream_llm_base_url or "").strip()
    key = (settings.upstream_llm_api_key or "").strip()
    model = str(model_from_body or settings.upstream_llm_model or "").strip()
    if not base or not key:
        raise UpstreamLlmError(
            "platform upstream not configured (UPSTREAM_LLM_BASE_URL / API_KEY)",
            status_code=503,
        )
    if not model:
        raise UpstreamLlmError("model is required", status_code=400)
    return base, key, model, False


def resolve_upstream(
    body: dict[str, Any],
    settings: Settings,
) -> tuple[str, str, str]:
    """
    Synchronous upstream resolver (retained for existing sync unit tests).
    Returns (base_url, api_key, model).
    """
    base, key, model, is_req = _extract_upstream_params(body, settings)
    err_status = 400 if is_req else 500
    try:
        base = validate_upstream_base_url(
            base, deny_private=settings.upstream_deny_private
        )
    except UnsafeUpstreamError as exc:
        raise UpstreamLlmError(str(exc), status_code=err_status) from exc
    host = base.split("://", 1)[-1].split("/", 1)[0]
    log.info("upstream mode=%s host=%s model=%s", "request" if is_req else "platform", host, model)
    return base, key, model


async def resolve_upstream_async(
    body: dict[str, Any],
    settings: Settings,
) -> tuple[str, str, str]:
    """Async upstream resolver that avoids blocking the event loop on DNS."""
    base, key, model, is_req = _extract_upstream_params(body, settings)
    err_status = 400 if is_req else 500
    try:
        base = await validate_upstream_base_url_async(
            base, deny_private=settings.upstream_deny_private
        )
    except UnsafeUpstreamError as exc:
        raise UpstreamLlmError(str(exc), status_code=err_status) from exc
    host = base.split("://", 1)[-1].split("/", 1)[0]
    log.info("upstream mode=%s host=%s model=%s", "request" if is_req else "platform", host, model)
    return base, key, model


def _strip_gateway_fields(body: dict[str, Any]) -> dict[str, Any]:
    """Remove fields that must not be forwarded to real providers."""
    out = dict(body)
    out.pop("upstream", None)
    out["stream"] = False
    return out


async def chat_completions(
    body: dict[str, Any],
    settings: Settings,
) -> dict[str, Any]:
    if body.get("stream") is True:
        raise UpstreamLlmError("streaming is not supported", status_code=400)

    base_url, api_key, model = await resolve_upstream_async(body, settings)
    payload = _strip_gateway_fields(body)
    payload["model"] = model

    url = f"{base_url}/chat/completions"
    timeout = max(1.0, settings.upstream_timeout_ms / 1000.0)
    max_resp = max(65_536, int(settings.max_response_bytes or 4 * 1024 * 1024))
    import asyncio

    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Accept-Encoding": "gzip, deflate, identity",
        "User-Agent": "wechat-ai-tools/1.0",
    }

    sem = get_concurrency_semaphore(settings.max_concurrent_requests, pool="llm")
    client = get_shared_client()
    token = deny_private_ctx.set(settings.upstream_deny_private)
    try:
        async with sem:
            async with asyncio.timeout(timeout):
                async with client.stream(
                    "POST", url, json=payload, headers=headers, timeout=timeout
                ) as resp:
                    status = resp.status_code
                    raw = await read_response_bytes_bounded(resp, max_resp)
    except UnsafeUpstreamError as exc:
        raise UpstreamLlmError(str(exc), status_code=400) from exc
    except ResponseTooLargeError as exc:
        raise UpstreamLlmError(str(exc), status_code=502) from exc
    except (httpx.TimeoutException, TimeoutError) as exc:
        raise UpstreamLlmError("upstream LLM timeout", status_code=504) from exc
    except httpx.RequestError as exc:
        log.warning("upstream request error: %s", type(exc).__name__)
        raise UpstreamLlmError(
            f"upstream request failed: {type(exc).__name__}",
            status_code=502,
        ) from exc
    finally:
        deny_private_ctx.reset(token)

    if status >= 400:
        snippet = _scrub_error_text(raw.decode("utf-8", errors="replace"))
        log.warning("upstream HTTP %s body_len=%s", status, len(raw))
        raise UpstreamLlmError(
            f"upstream LLM error HTTP {status}: {snippet}",
            status_code=502 if status >= 500 else 400,
        )

    import json

    try:
        data = json.loads(raw)
    except Exception as exc:  # noqa: BLE001
        raise UpstreamLlmError("upstream returned non-JSON", status_code=502) from exc
    if not isinstance(data, dict):
        raise UpstreamLlmError("upstream returned invalid JSON object", status_code=502)
    return data
