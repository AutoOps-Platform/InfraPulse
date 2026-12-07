# InfraPulse Container Lambda Load Tester (k6 + Locust)
# Multi-stage build using official AWS Lambda Python 3.12 base image (AL2023) + pre-baked k6 binary.
# Lean serverless image — zero Java, JMeter, or Taurus overhead.

FROM public.ecr.aws/amazonlinux/amazonlinux:2023 AS k6-fetcher

ARG TARGETARCH=amd64
ARG K6_VERSION=1.5.0

RUN set -euo pipefail \
    && dnf install -y --setopt=install_weak_deps=0 tar gzip \
    && case "${TARGETARCH}" in \
        amd64|x86_64) K6_ARCH="amd64" ;; \
        arm64|aarch64) K6_ARCH="arm64" ;; \
        *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
       esac \
    && K6_ARCHIVE="k6-v${K6_VERSION}-linux-${K6_ARCH}.tar.gz" \
    && curl -fsSL "https://github.com/grafana/k6/releases/download/v${K6_VERSION}/${K6_ARCHIVE}" -o "/tmp/${K6_ARCHIVE}" \
    && curl -fsSL "https://github.com/grafana/k6/releases/download/v${K6_VERSION}/k6-v${K6_VERSION}-checksums.txt" -o /tmp/k6-checksums.txt \
    && EXPECTED=$(grep " ${K6_ARCHIVE}\$" /tmp/k6-checksums.txt | awk '{print $1}') \
    && ACTUAL=$(sha256sum "/tmp/${K6_ARCHIVE}" | awk '{print $1}') \
    && test -n "${EXPECTED}" && test "${EXPECTED}" = "${ACTUAL}" \
    && tar -xzf "/tmp/${K6_ARCHIVE}" -C /tmp \
    && install -m 0755 "/tmp/k6-v${K6_VERSION}-linux-${K6_ARCH}/k6" /usr/local/bin/k6 \
    && /usr/local/bin/k6 version

FROM public.ecr.aws/lambda/python:3.12

ARG LOCUST_VERSION=2.43.3

COPY --from=k6-fetcher /usr/local/bin/k6 /usr/local/bin/k6

# Official AWS Lambda Python image already includes awslambdaric and boto3.
# Install Locust into the Lambda runtime Python environment.
RUN pip install --no-cache-dir --upgrade pip \
    && pip install --no-cache-dir "locust==${LOCUST_VERSION}" \
    && locust --version \
    && /usr/local/bin/k6 version

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOME=/tmp

COPY services/load-tester/app ${LAMBDA_TASK_ROOT}/app

CMD ["app.handler.lambda_handler"]
