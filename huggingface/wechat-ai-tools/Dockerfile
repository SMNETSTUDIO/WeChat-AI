# syntax=docker/dockerfile:1
# wechat-ai-tools — Hugging Face Spaces / self-hosted Docker image

FROM python:3.12-slim-bookworm

LABEL org.opencontainers.image.title="wechat-ai-tools" \
      org.opencontainers.image.description="WeChat-AI tools gateway: web search + user custom LLM proxy" \
      org.opencontainers.image.source="https://github.com/wechat-ai/wechat-ai"

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HOST=0.0.0.0 \
    PORT=7860

RUN groupadd --system --gid 1000 app \
  && useradd --system --uid 1000 --gid app --create-home --home-dir /home/app app

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY --chown=app:app . .

USER app

EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=8s --start-period=20s --retries=3 \
  CMD python -c "import os, urllib.request; p = os.environ.get('PORT', '7860'); urllib.request.urlopen(f'http://127.0.0.1:{p}/health', timeout=5)"

CMD ["sh", "-c", "exec uvicorn app:app --host \"${HOST:-0.0.0.0}\" --port \"${PORT:-7860}\" --workers \"${WEB_CONCURRENCY:-1}\" --limit-concurrency \"${UVICORN_LIMIT_CONCURRENCY:-64}\" --timeout-graceful-shutdown 15"]
