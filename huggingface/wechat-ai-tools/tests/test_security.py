import pytest
from fastapi import HTTPException
from httpx import ASGITransport, AsyncClient
from starlette.requests import Request

from app import app
from config import Settings, get_settings
from routers.deps import require_tools_auth
from services.security import UnsafeUpstreamError, validate_upstream_base_url


def test_accepts_https_public_host():
    url = validate_upstream_base_url(
        "https://example.com/v1/",
        deny_private=False,
    )
    assert url == "https://example.com/v1"


def test_rejects_localhost():
    with pytest.raises(UnsafeUpstreamError):
        validate_upstream_base_url("http://localhost:8080/v1", deny_private=True)


def test_rejects_non_http():
    with pytest.raises(UnsafeUpstreamError):
        validate_upstream_base_url("ftp://example.com/v1", deny_private=False)


def test_rejects_embedded_credentials():
    with pytest.raises(UnsafeUpstreamError):
        validate_upstream_base_url(
            "https://user:pass@example.com/v1",
            deny_private=False,
        )


@pytest.mark.parametrize(
    "bad_url",
    [
        "http://100.100.100.200/latest/meta-data",
        "http://[::ffff:100.100.100.200]/v1",
        "http://169.254.169.254/latest/meta-data",
        "http://[2002:7f00:0001::]/v1",
        "http://[64:ff9b::7f00:1]/v1",
        "https://example.com/v1?x=1",
        "https://example.com/v1#frag",
        "https://example.com:6379/v1",
        "https://example.com:99999/v1",
        "https://metadata.tencentyun.com/latest",
        "http://redis/v1",
    ],
)
def test_rejects_ssrf_bypasses(bad_url: str):
    with pytest.raises(UnsafeUpstreamError):
        validate_upstream_base_url(bad_url, deny_private=True)


def _dummy_request(headers: dict[str, str] | None = None) -> Request:
    raw_headers = [
        (k.lower().encode("latin-1"), v.encode("latin-1"))
        for k, v in (headers or {}).items()
    ]
    return Request({"type": "http", "headers": raw_headers})


def test_auth_fails_closed_when_key_missing():
    settings = Settings(TOOLS_API_KEY="", ALLOW_INSECURE_NO_AUTH=False)
    with pytest.raises(HTTPException) as exc:
        require_tools_auth(_dummy_request(), None, settings)
    assert exc.value.status_code == 503


def test_auth_allows_explicit_insecure_demo_mode():
    settings = Settings(TOOLS_API_KEY="", ALLOW_INSECURE_NO_AUTH=True)
    require_tools_auth(_dummy_request(), None, settings)


def test_auth_rejects_wrong_key_and_accepts_valid():
    settings = Settings(TOOLS_API_KEY="super-secret-tools-key")
    with pytest.raises(HTTPException) as exc:
        require_tools_auth(_dummy_request({"x-api-key": "wrong"}), None, settings)
    assert exc.value.status_code == 401
    require_tools_auth(_dummy_request({"x-api-key": "super-secret-tools-key"}), None, settings)


@pytest.mark.asyncio
async def test_health_is_minimal_and_stream_rejected():
    app.dependency_overrides[get_settings] = lambda: Settings(
        TOOLS_API_KEY="k123", ALLOW_INSECURE_NO_AUTH=False
    )
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as client:
            h = await client.get("/health")
            assert h.status_code == 200
            assert h.json() == {"ok": True, "service": "wechat-ai-tools"}

            r = await client.post(
                "/v1/chat/completions",
                headers={"Authorization": "Bearer k123"},
                json={"messages": [{"role": "user", "content": "hi"}], "stream": True},
            )
            assert r.status_code == 400
    finally:
        app.dependency_overrides.clear()


@pytest.mark.asyncio
async def test_body_size_limit_enforced_for_chunked_transfer():
    app.dependency_overrides[get_settings] = lambda: Settings(
        TOOLS_API_KEY="k123", ALLOW_INSECURE_NO_AUTH=False
    )

    async def big_chunks():
        for _ in range(30):
            yield b"x" * 65_536

    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as client:
            r = await client.post(
                "/v1/chat/completions",
                headers={"Authorization": "Bearer k123"},
                content=big_chunks(),
            )
            assert r.status_code == 413
    finally:
        app.dependency_overrides.clear()


@pytest.mark.asyncio
async def test_bounded_read_gzip_and_content_encoding_guards():
    import gzip
    import httpx
    from services.http_client import ResponseTooLargeError, read_response_bytes_bounded

    small_gz = gzip.compress(b'{"ok":true}')
    resp_ok = httpx.Response(
        200,
        headers={"content-encoding": "gzip"},
        stream=httpx.ByteStream(small_gz),
    )
    assert await read_response_bytes_bounded(resp_ok, 1024) == b'{"ok":true}'

    # Highly compressible payload that fits compressed but exceeds max_bytes decompressed
    bomb_gz = gzip.compress(b"A" * 50_000)
    assert len(bomb_gz) < 2048
    resp_bomb = httpx.Response(
        200,
        headers={"content-encoding": "gzip"},
        stream=httpx.ByteStream(bomb_gz),
    )
    with pytest.raises(ResponseTooLargeError):
        await read_response_bytes_bounded(resp_bomb, 4096)

    for enc in ("br", "zstd"):
        resp_bad = httpx.Response(
            200,
            headers={"content-encoding": enc},
            stream=httpx.ByteStream(b"abc"),
        )
        with pytest.raises(ResponseTooLargeError):
            await read_response_bytes_bounded(resp_bad, 1024)


def test_normalize_result_rejects_bad_schemes_and_truncates():
    from services.web_search import _normalize_result

    assert _normalize_result("x", "javascript:alert(1)", "s") is None
    assert _normalize_result("x", "file:///etc/passwd", "s") is None
    assert _normalize_result("x", "ftp://example.com/a", "s") is None
    item = _normalize_result("t" * 500, "https://example.com/p", "s" * 2000)
    assert item is not None
    assert len(item["title"]) == 300
    assert len(item["snippet"]) == 1000
    assert item["url"] == "https://example.com/p"
