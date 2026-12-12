# syntax=docker/dockerfile:1.7
# Build context: THIS folder (services/analytics), e.g. Render "Root Directory" = services/analytics.
FROM python:3.13-slim AS base
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PROMPTS_DIR=/app/prompts PORT=8000
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin fincore
COPY --chown=fincore app ./app
COPY --chown=fincore data ./data
COPY --chown=fincore prompts ./prompts
USER 10001
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=3s --start-period=15s --retries=3 CMD python -c "import os,urllib.request,sys;sys.exit(0 if urllib.request.urlopen(f'http://127.0.0.1:{os.environ.get(\"PORT\",\"8000\")}/health/live',timeout=2).status==200 else 1)"
CMD ["sh", "-c", "exec uvicorn app.main:create_app --factory --host 0.0.0.0 --port ${PORT:-8000} --proxy-headers --timeout-graceful-shutdown 15"]
