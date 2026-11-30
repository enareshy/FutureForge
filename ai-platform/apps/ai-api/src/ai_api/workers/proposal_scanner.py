"""Proposal scanner worker: raises unprompted proposals for people to approve.

``--once`` scans every tenant a single time; ``--watch`` repeats on an interval. Does nothing unless
``AI_PROPOSAL_SCANNER_ENABLED=true``. It only ever *proposes*: approval and execution stay with
people.
"""

from __future__ import annotations

import argparse
import asyncio
import signal

from ai_api.application.services.audit_service import AuditService
from ai_api.application.services.copilot_actions import CopilotActionService
from ai_api.application.services.enterprise_actions import EnterpriseActionExecutor
from ai_api.application.services.governance_service import GovernanceService
from ai_api.application.services.graph_query_service import GraphQueryService
from ai_api.application.services.graph_service import GraphService
from ai_api.application.services.manufacturing_service import ManufacturingService
from ai_api.application.services.product_service import ProductService
from ai_api.application.services.proposal_scanner import ProposalScanner
from ai_api.application.services.quality_service import QualityService
from ai_api.config.settings import Settings, get_settings
from ai_api.infrastructure.db import PostgresDatabase, system_scope, tenant_scope
from ai_api.infrastructure.repositories import InMemoryAiRepository, PostgresAiRepository
from ai_api.security.access_control import AccessControl
from ai_api.security.policies import Policy
from ai_api.telemetry.logging import configure_logging, get_logger
from ai_api.workers.health import WorkerHealth, start_health_server

logger = get_logger("worker.proposal_scanner")
WORKER_NAME = "proposal-scanner"
_shutdown = asyncio.Event()
TENANT_PAGE = 500


def build_scanner(settings: Settings):
    if settings.ai_repository == "memory":
        repository = InMemoryAiRepository()
    else:
        repository = PostgresAiRepository(PostgresDatabase(settings))
    audit = AuditService(repository)
    governance = GovernanceService(repository)
    graph = GraphService(
        repository=repository, audit=audit, access=AccessControl(), governance=governance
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
    actions = CopilotActionService(
        repository=repository,
        audit=audit,
        policy=Policy(),
        settings=settings,
        executor=EnterpriseActionExecutor(settings),
    )
    scanner = ProposalScanner(
        graph=graph,
        graph_query=GraphQueryService(repository=repository, graph=graph, audit=audit),
        quality=quality,
        actions=actions,
    )
    return scanner, repository


async def scan_all(scanner: ProposalScanner, repository) -> tuple[int, int]:
    proposed = duplicates = 0
    after = 0
    while True:
        with system_scope():  # tenant enumeration is the one cross-tenant read
            tenants = await repository.list_graph_tenant_ids(
                limit=TENANT_PAGE, after_tenant_id=after
            )
        if not tenants:
            break
        for tenant_id in tenants:
            with tenant_scope(tenant_id):  # row-level security needs the tenant context
                outcome = await scanner.scan_tenant(tenant_id)
            proposed += outcome.proposed
            duplicates += outcome.duplicates
            if outcome.proposed or outcome.errors:
                logger.info(
                    "proposal_scanner.tenant",
                    tenant_id=tenant_id,
                    proposed=outcome.proposed,
                    duplicates=outcome.duplicates,
                    errors=outcome.errors,
                )
        after = tenants[-1]
    return proposed, duplicates


async def run(
    *, once: bool, settings: Settings | None = None, health: WorkerHealth | None = None
) -> None:
    settings = settings or get_settings()
    interval = settings.ai_proposal_scan_interval_seconds
    health = health or WorkerHealth(WORKER_NAME, max(300.0, interval * 3))
    if not settings.ai_proposal_scanner_enabled:
        logger.info("proposal_scanner.disabled", hint="set AI_PROPOSAL_SCANNER_ENABLED=true")
        health.success()
        if once:
            return
    scanner, repository = build_scanner(settings)
    _shutdown.clear()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _shutdown.set)
        except NotImplementedError:  # pragma: no cover - platform dependent
            pass
    while not _shutdown.is_set():
        try:
            if settings.ai_proposal_scanner_enabled:
                proposed, duplicates = await scan_all(scanner, repository)
                logger.info("proposal_scanner.cycle", proposed=proposed, duplicates=duplicates)
            health.success()
        except Exception as exc:  # noqa: BLE001 - retry on the next cycle
            health.failure(exc)
            logger.warning("proposal_scanner.cycle_failed", error=str(exc)[:500])
            if once:
                raise
        if once:
            return
        try:
            await asyncio.wait_for(_shutdown.wait(), timeout=interval)
        except TimeoutError:
            pass
    health.mark_shutdown()


def main() -> None:
    parser = argparse.ArgumentParser(description="Unprompted proposal scanner")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--once", action="store_true", help="scan once then exit")
    group.add_argument("--watch", action="store_true", help="scan continuously")
    parser.add_argument("--metrics-port", type=int, default=0)
    args = parser.parse_args()
    settings = get_settings()
    configure_logging(settings.ai_api_log_level, json_logs=settings.is_production)
    health = WorkerHealth(WORKER_NAME, max(300.0, settings.ai_proposal_scan_interval_seconds * 3))
    start_health_server(
        args.metrics_port,
        health,
        metrics_token=settings.ai_metrics_auth_token.get_secret_value(),
    )
    asyncio.run(run(once=not args.watch, settings=settings, health=health))


if __name__ == "__main__":
    main()
