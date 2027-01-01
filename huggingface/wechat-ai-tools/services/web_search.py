"""Web search backends (DDG default; optional SearXNG / Tavily / Parallel)."""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Iterator
from typing import Any
from urllib.parse import urlsplit

import httpx

from config import Settings
from services.http_client import (
    ResponseTooLargeError,
    get_concurrency_semaphore,
    get_shared_client,
    iter_raw_chunks,
    read_response_bytes_bounded,
    request_json_bounded,
)
from services.security import (
    UnsafeUpstreamError,
    deny_private_ctx,
    validate_upstream_base_url_async,
)

log = logging.getLogger("wechat-ai-tools.search")

# Parallel's streamable-HTTP MCP endpoint; keyless unless PARALLEL_API_KEY is set.
_PARALLEL_MCP_URL = "https://search.parallel.ai/mcp"
_PARALLEL_MCP_PROTOCOL = "2025-06-18"
# Excerpts are full passages, so keep a joined snippet near other backends' size.
_PARALLEL_SNIPPET_MAX_CHARS = 1000


class SearchError(RuntimeError):
    pass


def _clamp_max(n: int | None, settings: Settings) -> int:
    if n is None:
        return max(1, min(settings.search_max_results, 10))
    return max(1, min(int(n), settings.search_max_results, 10))


async def search_web(
    query: str,
    *,
    max_results: int | None,
    settings: Settings,
) -> list[dict[str, str]]:
    q = (query or "").strip()
    if not q:
        raise SearchError("query is required")
    if len(q) > 500:
        raise SearchError("query too long (max 500)")

    limit = _clamp_max(max_results, settings)
    provider = (settings.search_provider or "ddg").strip().lower()

    if provider == "parallel":
        return await _search_parallel(q, limit, settings)
    if provider == "tavily":
        return await _search_tavily(q, limit, settings)
    if provider == "searxng":
        return await _search_searxng(q, limit, settings)
    return await _search_ddg(q, limit, settings)


def _run_ddg_sync(query: str, limit: int, timeout_s: float) -> list[dict[str, Any]]:
    from duckduckgo_search import DDGS

    with DDGS(timeout=max(1, int(timeout_s))) as ddgs:
        return list(ddgs.text(query, max_results=limit))


_MAX_TITLE_CHARS = 300
_MAX_SNIPPET_CHARS = 1000


def _normalize_result(title: Any, url: Any, snippet: Any) -> dict[str, str] | None:
    u = str(url or "").strip()
    if not u or not _is_http_url(u):
        return None
    return {
        "title": str(title or "")[:_MAX_TITLE_CHARS],
        "url": u,
        "snippet": str(snippet or "")[:_MAX_SNIPPET_CHARS],
    }


async def _search_ddg(query: str, limit: int, settings: Settings) -> list[dict[str, str]]:
    try:
        import duckduckgo_search  # noqa: F401
    except ImportError as exc:
        raise SearchError("duckduckgo-search not installed") from exc

    timeout_s = max(1.0, settings.search_timeout_ms / 1000.0)
    sem = get_concurrency_semaphore(settings.max_concurrent_requests, pool="search")
    try:
        async with sem:
            raw = await asyncio.wait_for(
                asyncio.to_thread(_run_ddg_sync, query, limit, timeout_s),
                timeout=timeout_s + 1.5,
            )
    except asyncio.TimeoutError as exc:
        log.warning("ddg search timed out")
        raise SearchError("search timed out") from exc
    except Exception as exc:  # noqa: BLE001
        log.warning("ddg search failed: %s", type(exc).__name__)
        raise SearchError(f"search failed: {type(exc).__name__}") from exc

    results: list[dict[str, str]] = []
    for item in raw:
        if len(results) >= limit:
            break
        if not isinstance(item, dict):
            continue
        row = _normalize_result(
            item.get("title"),
            item.get("href") or item.get("link"),
            item.get("body") or item.get("snippet"),
        )
        if row:
            results.append(row)
    return results


async def _search_searxng(
    query: str, limit: int, settings: Settings
) -> list[dict[str, str]]:
    raw_base = (settings.searxng_url or "").strip().rstrip("/")
    if not raw_base:
        raise SearchError("SEARXNG_URL not configured")
    try:
        base = await validate_upstream_base_url_async(
            raw_base, deny_private=settings.upstream_deny_private
        )
    except UnsafeUpstreamError as exc:
        raise SearchError(f"invalid SEARXNG_URL: {exc}") from exc

    timeout = max(1.0, settings.search_timeout_ms / 1000.0)
    max_bytes = min(1_048_576, max(65_536, settings.max_response_bytes))
    params = {"q": query, "format": "json", "categories": "general"}
    sem = get_concurrency_semaphore(settings.max_concurrent_requests, pool="search")
    client = get_shared_client()
    token = deny_private_ctx.set(settings.upstream_deny_private)
    try:
        async with sem:
            status, data, _ = await request_json_bounded(
                client,
                "GET",
                base,
                params=params,
                timeout=timeout,
                max_bytes=max_bytes,
            )
    except (UnsafeUpstreamError, ResponseTooLargeError, httpx.HTTPError, ValueError, TimeoutError) as exc:
        log.warning("searxng search failed: %s", type(exc).__name__)
        raise SearchError(f"search failed: {type(exc).__name__}") from exc
    finally:
        deny_private_ctx.reset(token)

    if status >= 400 or not data:
        raise SearchError(f"search failed: HTTP {status}")

    out: list[dict[str, str]] = []
    for item in (data.get("results") or []):
        if len(out) >= limit:
            break
        if not isinstance(item, dict):
            continue
        row = _normalize_result(
            item.get("title"),
            item.get("url"),
            item.get("content") or item.get("snippet"),
        )
        if row:
            out.append(row)
    return out


async def _search_tavily(
    query: str, limit: int, settings: Settings
) -> list[dict[str, str]]:
    key = (settings.tavily_api_key or "").strip()
    if not key:
        raise SearchError("TAVILY_API_KEY not configured")
    timeout = max(1.0, settings.search_timeout_ms / 1000.0)
    max_bytes = min(1_048_576, max(65_536, settings.max_response_bytes))
    payload = {
        "api_key": key,
        "query": query,
        "max_results": limit,
        "include_answer": False,
    }
    sem = get_concurrency_semaphore(settings.max_concurrent_requests, pool="search")
    client = get_shared_client()
    token = deny_private_ctx.set(True)
    try:
        async with sem:
            status, data, _ = await request_json_bounded(
                client,
                "POST",
                "https://api.tavily.com/search",
                json=payload,
                timeout=timeout,
                max_bytes=max_bytes,
            )
    except (UnsafeUpstreamError, ResponseTooLargeError, httpx.HTTPError, ValueError, TimeoutError) as exc:
        log.warning("tavily search failed: %s", type(exc).__name__)
        raise SearchError(f"search failed: {type(exc).__name__}") from exc
    finally:
        deny_private_ctx.reset(token)

    if status >= 400 or not data:
        raise SearchError(f"search failed: HTTP {status}")

    out: list[dict[str, str]] = []
    for item in (data.get("results") or []):
        if len(out) >= limit:
            break
        if not isinstance(item, dict):
            continue
        row = _normalize_result(
            item.get("title"),
            item.get("url"),
            item.get("content"),
        )
        if row:
            out.append(row)
    return out


def _root_error_name(exc: BaseException) -> str:
    """Unwrap exception groups so the underlying transport error type is logged."""
    while isinstance(exc, BaseExceptionGroup) and exc.exceptions:
        exc = exc.exceptions[0]
    return type(exc).__name__


def _is_http_url(url: str) -> bool:
    try:
        parsed = urlsplit(url)
    except ValueError:
        return False
    return parsed.scheme in ("http", "https") and bool(parsed.hostname)


def _iter_sse_data(text: str) -> Iterator[str]:
    data: list[str] = []
    for line in text.splitlines():
        if line.startswith("data:"):
            data.append(line[5:].lstrip())
        elif not line.strip() and data:
            yield "\n".join(data)
            data = []
    if data:
        yield "\n".join(data)


def _parse_jsonrpc_reply(raw: bytes, content_type: str) -> dict[str, Any]:
    """Decode a streamable-HTTP MCP reply, sent either as JSON or as SSE."""
    text = raw.decode("utf-8", errors="replace")
    if "text/event-stream" in content_type.lower():
        for message in _iter_sse_data(text):
            parsed = json.loads(message)
            if isinstance(parsed, dict) and ("result" in parsed or "error" in parsed):
                return parsed
        raise ValueError("no JSON-RPC message in SSE stream")
    parsed = json.loads(text)
    if not isinstance(parsed, dict):
        raise ValueError("JSON-RPC reply is not an object")
    return parsed


def _tool_result_payload(result: dict[str, Any]) -> dict[str, Any]:
    """Prefer structuredContent, falling back to the JSON carried in text parts."""
    data = result.get("structuredContent")
    if isinstance(data, dict):
        return data
    parts = result.get("content")
    if not isinstance(parts, list):
        raise ValueError("tool result has no content")
    text = "\n".join(
        part["text"]
        for part in parts
        if isinstance(part, dict)
        and part.get("type") == "text"
        and isinstance(part.get("text"), str)
    )
    data = json.loads(text)
    if not isinstance(data, dict):
        raise ValueError("tool result text is not an object")
    return data


async def _search_parallel(
    query: str, limit: int, settings: Settings
) -> list[dict[str, str]]:
    """Call Parallel's Search MCP with one bounded JSON-RPC tools/call request."""
    timeout = max(1.0, settings.search_timeout_ms / 1000.0)
    max_bytes = min(1_048_576, max(65_536, settings.max_response_bytes))
    headers = {
        "Content-Type": "application/json",
        # The endpoint answers a single request with either JSON or one SSE event.
        "Accept": "application/json, text/event-stream",
        "Accept-Encoding": "gzip, deflate, identity",
        "MCP-Protocol-Version": _PARALLEL_MCP_PROTOCOL,
        "User-Agent": "wechat-ai-tools/1.0",
    }
    key = (settings.parallel_api_key or "").strip()
    if key:
        headers["Authorization"] = f"Bearer {key}"
    # Searches arrive here without a conversation identity, so the optional
    # session_id argument stays unset rather than being invented per call.
    payload = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": "web_search",
            "arguments": {"objective": query, "search_queries": [query]},
        },
    }

    sem = get_concurrency_semaphore(settings.max_concurrent_requests, pool="search")
    client = get_shared_client()
    token = deny_private_ctx.set(True)
    message: dict[str, Any] | None = None
    status = 0
    content_type = ""
    raw = b""
    try:
        async with sem:
            async with asyncio.timeout(timeout):
                async with client.stream(
                    "POST",
                    _PARALLEL_MCP_URL,
                    json=payload,
                    headers=headers,
                    timeout=timeout,
                ) as resp:
                    status = resp.status_code
                    content_type = resp.headers.get("content-type", "")
                    encoding = (resp.headers.get("content-encoding") or "").strip().lower()
                    if (
                        "text/event-stream" in content_type.lower()
                        and encoding in ("", "identity")
                        and status < 400
                    ):
                        buf = bytearray()
                        data_lines: list[str] = []
                        async for chunk in iter_raw_chunks(resp):
                            if len(buf) + len(chunk) > max_bytes:
                                raise ResponseTooLargeError("upstream response exceeded size limit")
                            buf.extend(chunk)
                            while b"\n" in buf:
                                nl = buf.index(b"\n")
                                line = bytes(buf[:nl]).rstrip(b"\r").decode("utf-8", errors="replace")
                                del buf[: nl + 1]
                                if line.startswith("data:"):
                                    data_lines.append(line[5:].lstrip())
                                elif not line.strip() and data_lines:
                                    parsed = json.loads("\n".join(data_lines))
                                    data_lines.clear()
                                    if isinstance(parsed, dict) and ("result" in parsed or "error" in parsed):
                                        message = parsed
                                        break
                            if message is not None:
                                break
                        if message is None and buf:
                            tail_line = bytes(buf).rstrip(b"\r").decode("utf-8", errors="replace")
                            if tail_line.startswith("data:"):
                                data_lines.append(tail_line[5:].lstrip())
                        if message is None and data_lines:
                            parsed = json.loads("\n".join(data_lines))
                            if isinstance(parsed, dict) and ("result" in parsed or "error" in parsed):
                                message = parsed
                        if message is None:
                            raise ValueError("no JSON-RPC message in SSE stream")
                    else:
                        raw = await read_response_bytes_bounded(resp, max_bytes)
    except (
        UnsafeUpstreamError,
        ResponseTooLargeError,
        httpx.HTTPError,
        ValueError,
        TimeoutError,
        ExceptionGroup,
    ) as exc:
        name = _root_error_name(exc)
        log.warning("parallel search failed: %s", name)
        raise SearchError(f"search failed: {name}") from exc
    finally:
        deny_private_ctx.reset(token)

    if status >= 400:
        raise SearchError(f"search failed: HTTP {status}")

    try:
        if message is None:
            message = _parse_jsonrpc_reply(raw, content_type)
        if message.get("error") is not None:
            raise SearchError("search failed: Parallel reported an error")
        result = message.get("result")
        if not isinstance(result, dict):
            raise ValueError("JSON-RPC reply has no result")
        if result.get("isError"):
            raise SearchError("search failed: Parallel reported an error")
        data = _tool_result_payload(result)
    except ValueError as exc:
        log.warning("parallel search failed: %s", type(exc).__name__)
        raise SearchError("search failed: invalid Parallel response") from exc

    results = data.get("results")
    if not isinstance(results, list):
        raise SearchError("search failed: invalid Parallel response")

    out: list[dict[str, str]] = []
    for item in results:
        if len(out) >= limit:
            break
        # One bad entry should not discard the rest of an otherwise good page.
        if not isinstance(item, dict):
            continue
        url = item.get("url")
        if not isinstance(url, str) or not _is_http_url(url):
            continue
        title = item.get("title")
        excerpts = item.get("excerpts")
        snippet = "\n\n".join(
            e for e in (excerpts if isinstance(excerpts, list) else []) if isinstance(e, str)
        )
        out.append(
            {
                "title": (title if isinstance(title, str) else "")[:_MAX_TITLE_CHARS],
                "url": url,
                "snippet": snippet[:_PARALLEL_SNIPPET_MAX_CHARS],
            }
        )
    return out
