"""Shared pooled httpx.AsyncClient with IP-pinned SSRF protection and bounded reads."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx

from services.security import PinnedNetworkBackend, UnsafeUpstreamError

_shared_client: httpx.AsyncClient | None = None
_shared_sem: asyncio.Semaphore | None = None
_shared_sem_limit: int = 0


def build_pinned_client() -> httpx.AsyncClient:
    transport = httpx.AsyncHTTPTransport(
        verify=True,
        http2=False,
        limits=httpx.Limits(max_connections=100, max_keepalive_connections=20),
        trust_env=False,
    )
    # Pin DNS resolution directly on the underlying httpcore pool so validation
    # and TCP connect share a single lookup (defeats DNS rebinding).
    transport._pool._network_backend = PinnedNetworkBackend()  # type: ignore[attr-defined]
    return httpx.AsyncClient(
        transport=transport,
        follow_redirects=False,
        trust_env=False,
    )


def set_shared_client(client: httpx.AsyncClient | None) -> None:
    global _shared_client
    _shared_client = client


def get_shared_client() -> httpx.AsyncClient:
    global _shared_client
    if _shared_client is None or _shared_client.is_closed:
        _shared_client = build_pinned_client()
    return _shared_client


def get_concurrency_semaphore(limit: int) -> asyncio.Semaphore:
    global _shared_sem, _shared_sem_limit
    cap = max(1, int(limit or 32))
    if _shared_sem is None or _shared_sem_limit != cap:
        _shared_sem = asyncio.Semaphore(cap)
        _shared_sem_limit = cap
    return _shared_sem


class ResponseTooLargeError(RuntimeError):
    pass


async def read_response_bytes_bounded(
    resp: httpx.Response, max_bytes: int
) -> bytes:
    """Stream response bytes up to max_bytes to prevent OOM from oversized upstreams."""
    cl = resp.headers.get("content-length")
    if cl and cl.isdigit() and int(cl) > max_bytes:
        raise ResponseTooLargeError("upstream response exceeded size limit")
    chunks: list[bytes] = []
    total = 0
    async for chunk in resp.aiter_bytes():
        total += len(chunk)
        if total > max_bytes:
            raise ResponseTooLargeError("upstream response exceeded size limit")
        chunks.append(chunk)
    return b"".join(chunks)


async def request_json_bounded(
    client: httpx.AsyncClient,
    method: str,
    url: str,
    *,
    max_bytes: int,
    timeout: float,
    **kwargs: Any,
) -> tuple[int, dict[str, Any] | None, str]:
    """
    Execute an HTTP request streaming the response body with a strict byte cap.
    Returns (status_code, parsed_json_if_ok, raw_text_snippet_if_error).
    """
    try:
        async with client.stream(method, url, timeout=timeout, **kwargs) as resp:
            raw = await read_response_bytes_bounded(resp, max_bytes)
            status = resp.status_code
    except UnsafeUpstreamError:
        raise
    if status >= 400:
        return status, None, raw.decode("utf-8", errors="replace")[:300]
    try:
        parsed = json.loads(raw)
    except Exception:  # noqa: BLE001
        return status, None, ""
    if not isinstance(parsed, dict):
        return status, None, ""
    return status, parsed, ""
