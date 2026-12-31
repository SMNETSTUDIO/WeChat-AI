"""Web search backends (DDG default; optional SearXNG / Tavily)."""

from __future__ import annotations

import asyncio
import logging
from typing import Any

import httpx

from config import Settings
from services.http_client import (
    ResponseTooLargeError,
    get_concurrency_semaphore,
    get_shared_client,
    request_json_bounded,
)
from services.security import (
    UnsafeUpstreamError,
    deny_private_ctx,
    validate_upstream_base_url_async,
)

log = logging.getLogger("wechat-ai-tools.search")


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

    if provider == "tavily":
        return await _search_tavily(q, limit, settings)
    if provider == "searxng":
        return await _search_searxng(q, limit, settings)
    return await _search_ddg(q, limit, settings)


def _run_ddg_sync(query: str, limit: int, timeout_s: float) -> list[dict[str, Any]]:
    from duckduckgo_search import DDGS

    with DDGS(timeout=max(1, int(timeout_s))) as ddgs:
        return list(ddgs.text(query, max_results=limit))


async def _search_ddg(query: str, limit: int, settings: Settings) -> list[dict[str, str]]:
    try:
        import duckduckgo_search  # noqa: F401
    except ImportError as exc:
        raise SearchError("duckduckgo-search not installed") from exc

    timeout_s = max(1.0, settings.search_timeout_ms / 1000.0)
    sem = get_concurrency_semaphore(settings.max_concurrent_requests)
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
    for item in raw[:limit]:
        results.append(
            {
                "title": str(item.get("title") or ""),
                "url": str(item.get("href") or item.get("link") or ""),
                "snippet": str(item.get("body") or item.get("snippet") or ""),
            }
        )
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
    sem = get_concurrency_semaphore(settings.max_concurrent_requests)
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
    except (UnsafeUpstreamError, ResponseTooLargeError, httpx.HTTPError, ValueError) as exc:
        log.warning("searxng search failed: %s", type(exc).__name__)
        raise SearchError(f"search failed: {type(exc).__name__}") from exc
    finally:
        deny_private_ctx.reset(token)

    if status >= 400 or not data:
        raise SearchError(f"search failed: HTTP {status}")

    out: list[dict[str, str]] = []
    for item in (data.get("results") or [])[:limit]:
        out.append(
            {
                "title": str(item.get("title") or ""),
                "url": str(item.get("url") or ""),
                "snippet": str(item.get("content") or item.get("snippet") or ""),
            }
        )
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
    sem = get_concurrency_semaphore(settings.max_concurrent_requests)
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
    except (UnsafeUpstreamError, ResponseTooLargeError, httpx.HTTPError, ValueError) as exc:
        log.warning("tavily search failed: %s", type(exc).__name__)
        raise SearchError(f"search failed: {type(exc).__name__}") from exc
    finally:
        deny_private_ctx.reset(token)

    if status >= 400 or not data:
        raise SearchError(f"search failed: HTTP {status}")

    out: list[dict[str, str]] = []
    for item in (data.get("results") or [])[:limit]:
        out.append(
            {
                "title": str(item.get("title") or ""),
                "url": str(item.get("url") or ""),
                "snippet": str(item.get("content") or ""),
            }
        )
    return out
