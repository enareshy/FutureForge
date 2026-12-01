# syntax=docker/dockerfile:1.7
#
# Enterprise database backup / restore-drill image. Build from the repository root:
#   docker build -f ops/backup/Dockerfile -t futureforge/enterprise-backup:0.1.0 .
#
# PostgreSQL 16 client tools (the server may be newer than the application's base image; pg_dump must not be older than the
# server). boto3 is the only Python dependency; the tool itself uses the standard library.
FROM postgres:16.9-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/backup-venv/bin:${PATH}"

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv gnupg ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/backup-venv \
 && /opt/backup-venv/bin/pip install --no-cache-dir boto3==1.43.111

# The base image already has a `backup` user at uid 34; use a dedicated account at the id the manifests pin.
RUN groupadd --system --gid 10001 helix-backup \
 && useradd --system --uid 10001 --gid helix-backup --no-create-home --shell /usr/sbin/nologin helix-backup \
 && mkdir -p /backup \
 && chown helix-backup:helix-backup /backup

WORKDIR /app
COPY --chown=helix-backup:helix-backup ops/backup/helix_backup.py /app/helix_backup.py

USER helix-backup
ENTRYPOINT ["python3", "/app/helix_backup.py"]
CMD ["--help"]
