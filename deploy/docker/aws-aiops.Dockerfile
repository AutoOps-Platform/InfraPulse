FROM docker.io/library/python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    HOME=/tmp

WORKDIR /app

RUN groupadd --gid 10003 aiops \
    && useradd --uid 10003 --gid 10003 --no-create-home --shell /usr/sbin/nologin aiops \
    && pip install --no-cache-dir \
        "fastapi>=0.115.0,<1.0" \
        "uvicorn>=0.30.0,<1.0" \
        "httpx>=0.27.0,<1.0" \
        "pydantic>=2.8.0,<3.0" \
        "pydantic-settings>=2.4.0,<3.0"

COPY --chown=10003:10003 services/aiops-server/app ./app
COPY --chown=10003:10003 services/aiops-server/runbooks ./runbooks

USER 10003:10003
EXPOSE 8001

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8001"]
