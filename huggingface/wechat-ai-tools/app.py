"""
wechat-ai-tools — AI gateway for WeChat-AI user custom LLM + web search.

Platform (admin) LLM is called by the main site directly.
User-configured custom APIs and web search egress through this service.

Deploy: Docker image / Hugging Face Spaces (Docker).
"""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from config import get_settings
from routers import chat, health, search
from services.http_client import build_pinned_client, set_shared_client

settings = get_settings()
logging.basicConfig(
    level=getattr(logging, (settings.log_level or "info").upper(), logging.INFO),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
log = logging.getLogger("wechat-ai-tools")


class BodySizeLimitMiddleware:
    """Pure ASGI body size limiter — enforces limit even for chunked transfers."""

    def __init__(self, app: Any, max_bytes: int) -> None:
        self.app = app
        self.max_bytes = max(1024, int(max_bytes))

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = dict(scope.get("headers") or [])
        cl_raw = headers.get(b"content-length")
        if cl_raw and cl_raw.isdigit() and int(cl_raw) > self.max_bytes:
            resp = JSONResponse(
                status_code=413,
                content={"detail": "request body too large"},
            )
            await resp(scope, receive, send)
            return

        method = str(scope.get("method") or "GET").upper()
        if method in ("GET", "HEAD", "OPTIONS"):
            await self.app(scope, receive, send)
            return

        import asyncio

        chunks: list[bytes] = []
        received = 0
        try:
            async with asyncio.timeout(10.0):
                while True:
                    msg = await receive()
                    if msg["type"] == "http.disconnect":
                        return
                    if msg["type"] != "http.request":
                        break
                    body = msg.get("body") or b""
                    if body:
                        received += len(body)
                        if received > self.max_bytes:
                            resp = JSONResponse(
                                status_code=413,
                                content={"detail": "request body too large"},
                            )
                            await resp(scope, receive, send)
                            return
                        chunks.append(body)
                    if not msg.get("more_body", False):
                        break
        except TimeoutError:
            resp = JSONResponse(
                status_code=408,
                content={"detail": "request body read timeout"},
            )
            await resp(scope, receive, send)
            return

        full_body = b"".join(chunks)
        sent = False

        async def replay_receive() -> dict[str, Any]:
            nonlocal sent
            if not sent:
                sent = True
                return {"type": "http.request", "body": full_body, "more_body": False}
            return {"type": "http.disconnect"}

        await self.app(scope, replay_receive, send)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    client = build_pinned_client()
    set_shared_client(client)
    if not (settings.tools_api_key or "").strip() and not settings.allow_insecure_no_auth:
        log.warning(
            "TOOLS_API_KEY is unset; authenticated routes will return 503 until configured"
        )
    try:
        yield
    finally:
        await client.aclose()
        set_shared_client(None)


app = FastAPI(
    title="wechat-ai-tools",
    description=(
        "HTTP tools gateway for WeChat-AI: web search + proxy for user custom "
        "OpenAI-compatible LLM APIs. Platform LLM stays on the main site."
    ),
    version="1.0.0",
    lifespan=lifespan,
    docs_url="/docs" if settings.debug else None,
    redoc_url="/redoc" if settings.debug else None,
    openapi_url="/openapi.json" if settings.debug else None,
)

cors_list = [o.strip() for o in (settings.cors_origins or "").split(",") if o.strip()]
if cors_list:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=cors_list,
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "X-API-Key"],
    )

app.add_middleware(BodySizeLimitMiddleware, max_bytes=settings.max_body_bytes)

app.include_router(health.router)
app.include_router(search.router)
app.include_router(chat.router)


@app.get("/")
async def root() -> dict:
    return {
        "service": "wechat-ai-tools",
        "health": "/health",
        "endpoints": [
            "POST /v1/web-search",
            "POST /v1/chat/completions",
        ],
    }


def main() -> None:
    import uvicorn

    uvicorn.run(
        "app:app",
        host=settings.host,
        port=settings.port,
        log_level=(settings.log_level or "info").lower(),
        limit_concurrency=64,
        timeout_graceful_shutdown=15,
    )


if __name__ == "__main__":
    main()
