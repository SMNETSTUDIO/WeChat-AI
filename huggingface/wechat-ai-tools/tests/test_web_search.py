"""Parallel Search MCP backend: transport, parsing, limits, and provider routing."""

import asyncio
import json
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from config import Settings, get_settings
from routers.search import router
from services import http_client, web_search


class ParallelFixture:
    """Stands in for https://search.parallel.ai/mcp on the shared http client."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.results: object = [
            {
                "title": "Current facts",
                "url": "https://example.org/news?a=1",
                "excerpts": ["First", "Second"],
            },
            {"title": None, "url": "http://example.org/next", "excerpts": []},
        ]
        self.status = 200
        self.tool_error = False
        self.rpc_error = False
        self.structured = True
        self.sse = False
        self.padding = 0
        self.raw_body: str | None = None

    def _reply(self) -> dict:
        data = {"results": self.results}
        if self.padding:
            data["metadata"] = {"pad": "x" * self.padding}
        if self.rpc_error:
            return {"jsonrpc": "2.0", "id": 1, "error": {"code": -32000, "message": "nope"}}
        result = {
            "content": [{"type": "text", "text": json.dumps(data)}],
            "isError": self.tool_error,
        }
        if self.structured:
            result["structuredContent"] = data
        return {"jsonrpc": "2.0", "id": 1, "result": result}

    async def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.status >= 400:
            return httpx.Response(self.status, text="unavailable")
        body = self.raw_body if self.raw_body is not None else json.dumps(self._reply())
        if self.sse:
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=f"event: message\ndata: {body}\n\n",
            )
        return httpx.Response(
            200, headers={"content-type": "application/json"}, text=body
        )


@pytest.fixture
def backend():
    fixture = ParallelFixture()
    http_client.set_shared_client(
        httpx.AsyncClient(transport=httpx.MockTransport(fixture.handle))
    )
    try:
        yield fixture
    finally:
        http_client.set_shared_client(None)


def parallel_settings(**kwargs) -> Settings:
    return Settings(_env_file=None, SEARCH_PROVIDER="parallel", **kwargs)


def route_client(settings: Settings) -> TestClient:
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_settings] = lambda: settings
    return TestClient(app)


def test_route_returns_parallel_results(backend):
    settings = parallel_settings(TOOLS_API_KEY="gateway-only", SEARCH_MAX_RESULTS=1)
    with route_client(settings) as client:
        response = client.post(
            "/v1/web-search",
            headers={"Authorization": "Bearer gateway-only"},
            json={"query": " latest facts ", "max_results": 8},
        )

    assert response.status_code == 200
    assert response.json() == {
        "query": "latest facts",
        "results": [
            {
                "title": "Current facts",
                "url": "https://example.org/news?a=1",
                "snippet": "First\n\nSecond",
            }
        ],
    }
    assert len(backend.requests) == 1
    request = backend.requests[0]
    assert str(request.url) == "https://search.parallel.ai/mcp"
    assert request.headers["user-agent"] == "wechat-ai-tools/1.0"
    assert "text/event-stream" in request.headers["accept"]
    assert "authorization" not in request.headers
    assert json.loads(request.content) == {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": "web_search",
            "arguments": {
                "objective": "latest facts",
                "search_queries": ["latest facts"],
            },
        },
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("structured,sse", [(True, False), (False, False), (True, True)])
async def test_reads_json_text_and_sse_replies(backend, structured, sse):
    backend.structured, backend.sse = structured, sse
    hits = await web_search.search_web(
        "facts", max_results=10, settings=parallel_settings()
    )
    assert len(hits) == 2
    assert hits[1] == {"title": "", "url": "http://example.org/next", "snippet": ""}


@pytest.mark.asyncio
async def test_api_key_is_sent_when_configured(backend):
    await web_search.search_web(
        "facts",
        max_results=3,
        settings=parallel_settings(PARALLEL_API_KEY=" pk-test "),
    )
    assert backend.requests[0].headers["authorization"] == "Bearer pk-test"


@pytest.mark.asyncio
async def test_malformed_entries_are_skipped(backend):
    backend.results = [
        "not an object",
        {"url": "javascript:alert(1)", "excerpts": ["bad"]},
        {"title": "No url"},
        {"title": 7, "url": "https://example.org/a", "excerpts": ["keep", 9, None]},
        {"title": "Plain", "url": "https://example.org/b", "excerpts": "oops"},
    ]
    hits = await web_search.search_web(
        "facts", max_results=10, settings=parallel_settings()
    )
    assert hits == [
        {"title": "", "url": "https://example.org/a", "snippet": "keep"},
        {"title": "Plain", "url": "https://example.org/b", "snippet": ""},
    ]


@pytest.mark.asyncio
async def test_snippet_is_capped(backend):
    backend.results = [{"title": "Long", "url": "https://example.org/a", "excerpts": ["x" * 5000]}]
    hits = await web_search.search_web(
        "facts", max_results=3, settings=parallel_settings()
    )
    assert len(hits[0]["snippet"]) == web_search._PARALLEL_SNIPPET_MAX_CHARS


@pytest.mark.asyncio
async def test_oversized_response_is_rejected(backend):
    backend.padding = 200_000
    with pytest.raises(web_search.SearchError):
        await web_search.search_web(
            "facts",
            max_results=3,
            settings=parallel_settings(MAX_RESPONSE_BYTES=65_536),
        )


@pytest.mark.asyncio
async def test_uses_shared_client_and_concurrency_semaphore(backend, monkeypatch):
    shared = http_client.get_shared_client()
    seen: dict[str, object] = {}

    def spy_client() -> httpx.AsyncClient:
        seen["client"] = shared
        return shared

    def spy_semaphore(limit: int, *, pool: str = "default") -> asyncio.Semaphore:
        seen["limit"] = limit
        seen["pool"] = pool
        return http_client.get_concurrency_semaphore(limit, pool=pool)

    monkeypatch.setattr(web_search, "get_shared_client", spy_client)
    monkeypatch.setattr(web_search, "get_concurrency_semaphore", spy_semaphore)
    monkeypatch.setattr(
        web_search.httpx,
        "AsyncClient",
        lambda *a, **k: pytest.fail("parallel search must not open its own client"),
    )

    await web_search.search_web(
        "facts",
        max_results=3,
        settings=parallel_settings(MAX_CONCURRENT_REQUESTS=7),
    )
    assert seen == {"client": shared, "limit": 7, "pool": "search"}


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", [None, "ddg", "searxng", "tavily", "parallel"])
async def test_provider_selection(monkeypatch, provider):
    kwargs = {"SEARCH_PROVIDER": provider} if provider else {}
    settings = Settings(_env_file=None, **kwargs)
    expected = provider or "ddg"
    for name in ("ddg", "searxng", "tavily", "parallel"):
        stub = AsyncMock(
            return_value=[{"title": name, "url": "https://example.org", "snippet": "ok"}]
        )
        monkeypatch.setattr(web_search, "_search_" + name, stub)
    result = await web_search.search_web("q", max_results=3, settings=settings)
    assert result[0]["title"] == expected
    for name in ("ddg", "searxng", "tavily", "parallel"):
        awaited = getattr(web_search, "_search_" + name).await_count
        assert awaited == (1 if name == expected else 0)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure", ["tool_error", "rpc_error", "http_error", "bad_shape", "bad_json"]
)
async def test_failures_never_fall_back(backend, monkeypatch, failure):
    fallback = AsyncMock(side_effect=AssertionError("must not fall back"))
    monkeypatch.setattr(web_search, "_search_ddg", fallback)
    if failure == "http_error":
        backend.status = 503
    elif failure == "bad_shape":
        backend.results = "invalid"
    elif failure == "bad_json":
        backend.raw_body = "not json"
    else:
        setattr(backend, failure, True)

    with pytest.raises(web_search.SearchError):
        await web_search.search_web(
            "facts", max_results=3, settings=parallel_settings()
        )
    fallback.assert_not_awaited()


def test_gateway_auth_and_input_bounds(backend):
    settings = parallel_settings(TOOLS_API_KEY="private")
    with route_client(settings) as client:
        for headers in ({}, {"X-API-Key": "wrong"}):
            r = client.post("/v1/web-search", headers=headers, json={"query": "facts"})
            assert r.status_code == 401
        for body in ({"query": ""}, {"query": "x" * 501}, {"query": "f", "max_results": 11}):
            r = client.post("/v1/web-search", headers={"X-API-Key": "private"}, json=body)
            assert r.status_code == 422

    # Without a key the gateway fails closed before any search is attempted.
    with route_client(parallel_settings(TOOLS_API_KEY="")) as client:
        assert client.post("/v1/web-search", json={"query": "facts"}).status_code == 503
    assert backend.requests == []


def test_gateway_reports_parallel_error(backend):
    backend.tool_error = True
    settings = parallel_settings(TOOLS_API_KEY="", ALLOW_INSECURE_NO_AUTH=True)
    with route_client(settings) as client:
        response = client.post("/v1/web-search", json={"query": "facts"})
    assert response.status_code == 400
    assert "Parallel" in response.json()["detail"]
