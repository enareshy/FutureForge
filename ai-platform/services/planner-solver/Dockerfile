FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

# Pick up fixed OS packages that postdate the base image (the image scan fails on HIGH).
RUN apt-get update && apt-get -y --no-install-recommends upgrade && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 10001 solver
WORKDIR /app

COPY requirements.txt ./
RUN pip install -r requirements.txt

COPY planner_solver ./planner_solver
USER 10001

EXPOSE 8080
HEALTHCHECK --interval=20s --timeout=5s --start-period=10s --retries=5 \
  CMD ["python", "-c", "import sys,urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=3).status == 200 else 1)"]

CMD ["python", "-m", "planner_solver.server"]
