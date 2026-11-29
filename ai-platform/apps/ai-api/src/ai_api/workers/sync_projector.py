"""Sync projector worker: applies ``ai.sync_inbox`` events to the AI product/graph tables.

Usage:
    python -m ai_api.workers.sync_projector --once     # drain the current backlog and exit
    python -m ai_api.workers.sync_projector --watch    # poll continuously

Run a single replica (see ``application/services/sync_projector.py``). Rows that cannot be applied
are parked as ``skipped`` (with a reason) or ``failed`` after ``--max-attempts``; nothing is retried
forever and nothing blocks the rest of the queue.
"""

from __future__ import annotations

import argparse
import asyncio
import signal

from ai_api.application.services.audit_service import AuditService
from ai_api.application.services.governance_service import GovernanceService
from ai_api.application.services.graph_service import GraphService
from ai_api.application.services.manufacturing_service import ManufacturingService
from ai_api.application.services.product_service import ProductService
from ai_api.application.services.quality_service import QualityService
from ai_api.application.services.sync_projector import ProjectionResult, SyncProjector
from ai_api.config.settings import Settings, get_settings
from ai_api.infrastructure.db import PostgresDatabase
from ai_api.infrastructure.repositories import InMemoryAiRepository, PostgresAiRepository
from ai_api.infrastructure.sync import build_sync_inbox
from ai_api.security.access_control import AccessControl
from ai_api.telemetry.logging import configure_logging, get_logger
from ai_api.workers.health import WorkerHealth, start_health_server

logger = get_logger("worker.sync_projector")
WORKER_NAME = "sync-projector"

_shutdown = asyncio.Event()


def build_projector(settings: Settings) -> SyncProjector:
    if settings.ai_repository == "memory":
        repository = InMemoryAiRepository()
    else:
        repository = PostgresAiRepository(PostgresDatabase(settings))
    audit = AuditService(repository)
    governance = GovernanceService(repository)
    graph = GraphService(
        repository=repository,
        audit=audit,
        access=AccessControl(),
        governance=governance,
    )
    products = ProductService(
        repository=repository,
        audit=audit,
        access=AccessControl(),
        governance=governance,
        graph=graph,
        events=None,
    )
    manufacturing = ManufacturingService(
        repository=repository,
        products=products,
        audit=audit,
        access=AccessControl(),
        governance=governance,
        graph=graph,
        events=None,
    )
    quality = QualityService(
        repository=repository,
        products=products,
        manufacturing=manufacturing,
        audit=audit,
        access=AccessControl(),
        governance=governance,
        graph=graph,
        events=None,
    )
    return SyncProjector(
        build_sync_inbox(settings), products, repository, graph=graph, quality=quality
    )


async def _drain(projector: SyncProjector, settings: Settings) -> ProjectionResult:
    result = await projector.run_once(limit=settings.ai_worker_batch_size)
    if result.claimed:
        logger.info(
            "sync_projector.batch",
            claimed=result.claimed,
            projected=result.projected,
            skipped=result.skipped,
            retried=result.retried,
            failed=result.failed,
        )
    return result


async def run(
    *, once: bool, settings: Settings | None = None, health: WorkerHealth | None = None
) -> None:
    settings = settings or get_settings()
    health = health or WorkerHealth(WORKER_NAME, max(300.0, settings.ai_worker_poll_seconds * 6))
    projector = build_projector(settings)

    loop = asyncio.get_running_loop()
    _shutdown.clear()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _shutdown.set)
        except NotImplementedError:  # pragma: no cover - platform dependent
            pass

    if once:
        try:
            await _drain(projector, settings)
        except Exception as exc:  # noqa: BLE001 - surface a failed one-shot run
            health.failure(exc)
            raise
        health.success()
        return

    logger.info("sync_projector.started", poll_seconds=settings.ai_worker_poll_seconds)
    while not _shutdown.is_set():
        try:
            result = await _drain(projector, settings)
            health.success()
            idle = result.claimed == 0
        except Exception as exc:  # noqa: BLE001 - retry on the next poll
            idle = True
            health.failure(exc)
            logger.warning("sync_projector.cycle_failed", error=str(exc)[:500])
        if idle:
            try:
                await asyncio.wait_for(_shutdown.wait(), timeout=settings.ai_worker_poll_seconds)
            except TimeoutError:
                pass
    health.mark_shutdown()
    logger.info("sync_projector.stopped")


def main() -> None:
    parser = argparse.ArgumentParser(description="Enterprise sync projector worker")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--once", action="store_true", help="drain the backlog then exit")
    group.add_argument("--watch", action="store_true", help="poll continuously")
    parser.add_argument(
        "--metrics-port", type=int, default=0, help="expose health and metrics on this port"
    )
    parser.add_argument(
        "--health-stale-seconds",
        type=float,
        default=0.0,
        help="readiness fails when the last successful cycle is older than this",
    )
    args = parser.parse_args()
    settings = get_settings()
    configure_logging(settings.ai_api_log_level, json_logs=settings.is_production)
    stale = args.health_stale_seconds or max(300.0, settings.ai_worker_poll_seconds * 6)
    health = WorkerHealth(WORKER_NAME, stale)
    start_health_server(
        args.metrics_port,
        health,
        metrics_token=settings.ai_metrics_auth_token.get_secret_value(),
    )
    asyncio.run(run(once=not args.watch, settings=settings, health=health))


if __name__ == "__main__":
    main()
