"""Shared pooled httpx.AsyncClient with IP-pinned SSRF protection and bounded reads."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx

from services.security import PinnedNetworkBackend, UnsafeUpstreamError

import zlib

_shared_client: httpx.AsyncClient | None = None
_shared_sems: dict[str, tuple[int, asyncio.Semaphore]] = {}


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


def get_concurrency_semaphore(limit: int, *, pool: str = "default") -> asyncio.Semaphore:
    cap = max(1, int(limit or 32))
    existing = _shared_sems.get(pool)
    if existing is None or existing[0] != cap:
        sem = asyncio.Semaphore(cap)
        _shared_sems[pool] = (cap, sem)
        return sem
    return existing[1]


class ResponseTooLargeError(RuntimeError):
    pass


async def iter_raw_chunks(resp: httpx.Response):
    """Yield raw response chunks, supporting pre-buffered httpx MockTransport responses."""
    if resp.is_stream_consumed:
        content = getattr(resp, "_content", None)
        if content is not None:
            if content:
                yield content
            return
    async for chunk in resp.aiter_raw():
        yield chunk


async def read_response_bytes_bounded(
    resp: httpx.Response, max_bytes: int
) -> bytes:
    """
    Stream raw response bytes with bounded incremental decompression so gzip/deflate
    bombs cannot OOM the worker before byte caps trigger.
    """
    cl = resp.headers.get("content-length")
    if cl and cl.isdigit() and int(cl) > max_bytes:
        raise ResponseTooLargeError("upstream response exceeded size limit")

    encoding = (resp.headers.get("content-encoding") or "").strip().lower()
    if encoding in ("", "identity"):
        chunks: list[bytes] = []
        total = 0
        async for chunk in iter_raw_chunks(resp):
            total += len(chunk)
            if total > max_bytes:
                raise ResponseTooLargeError("upstream response exceeded size limit")
            chunks.append(chunk)
        return b"".join(chunks)

    if encoding == "gzip":
        decompressor = zlib.decompressobj(16 + zlib.MAX_WBITS)
    elif encoding == "deflate":
        decompressor = zlib.decompressobj()
    else:
        raise ResponseTooLargeError(f"unsupported content-encoding: {encoding}")

    out: list[bytes] = []
    raw_total = 0
    dec_total = 0
    async for raw_chunk in iter_raw_chunks(resp):
        raw_total += len(raw_chunk)
        if raw_total > max_bytes:
            raise ResponseTooLargeError("upstream response exceeded size limit")
        remaining = max_bytes - dec_total
        data = decompressor.decompress(raw_chunk, remaining + 1)
        dec_total += len(data)
        if dec_total > max_bytes or decompressor.unconsumed_tail:
            raise ResponseTooLargeError("upstream decompressed response exceeded size limit")
        if data:
            out.append(data)
    remaining = max_bytes - dec_total
    tail = decompressor.flush()
    dec_total += len(tail)
    if dec_total > max_bytes:
        raise ResponseTooLargeError("upstream decompressed response exceeded size limit")
    if tail:
        out.append(tail)
    return b"".join(out)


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
    Execute an HTTP request streaming the response body with a strict byte cap
    and overall deadline.
    Returns (status_code, parsed_json_if_ok, raw_text_snippet_if_error).
    """
    headers = dict(kwargs.pop("headers", None) or {})
    headers.setdefault("Accept-Encoding", "gzip, deflate, identity")
    try:
        async with asyncio.timeout(timeout):
            async with client.stream(method, url, timeout=timeout, headers=headers, **kwargs) as resp:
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
