"""Daily AI token quota per tenant: the model routes refuse once it is spent, reads never do."""

from __future__ import annotations

import pytest

from ai_api.api.deps import (
    _quota_cache,
    enforce_ai_budget,
    tenant_token_quota,
    tokens_used_today,
)
from ai_api.application.services.usage_service import UsageService
from ai_api.config.settings import get_settings
from ai_api.domain.errors import RateLimitError
from ai_api.infrastructure.repositories.memory_ai_repository import InMemoryAiRepository
from ai_api.security.policies import Principal


class _Req:
    def __init__(self, method: str) -> None:
        self.method = method


def _principal(tenant: int | None = 7) -> Principal:
    return Principal(user_id="1", username="u", tenant_id=tenant, permissions=frozenset({"*:*"}))


def _settings(**update):
    return get_settings().model_copy(update=update)


async def _usage(tokens: int, tenant: int = 7) -> UsageService:
    repo = InMemoryAiRepository()
    await repo.record_usage(tenant, {"kind": "input", "quantity": tokens, "unit": "tokens"})
    return UsageService(repository=repo)


@pytest.fixture(autouse=True)
def _clear_cache():
    _quota_cache.clear()
    yield
    _quota_cache.clear()


def test_the_quota_is_the_default_or_the_tenants_own() -> None:
    s = _settings(ai_tenant_daily_token_quota=1000, ai_tenant_token_quotas='{"7": 50, "8": 0}')
    assert tenant_token_quota(s, 7) == 50
    assert tenant_token_quota(s, 8) == 0  # an explicit 0 means no quota for that tenant
    assert tenant_token_quota(s, 9) == 1000
    assert tenant_token_quota(_settings(ai_tenant_token_quotas="not json"), 7) == 0


async def test_below_the_quota_the_request_goes_through() -> None:
    s = _settings(ai_tenant_daily_token_quota=1000)
    await enforce_ai_budget(_Req("POST"), _principal(), s, await _usage(999))


async def test_at_the_quota_a_model_request_is_refused_with_the_scope_and_the_quota() -> None:
    s = _settings(ai_tenant_daily_token_quota=1000)
    with pytest.raises(RateLimitError) as caught:
        await enforce_ai_budget(_Req("POST"), _principal(), s, await _usage(1000))
    assert caught.value.details == {"scope": "tenant_quota", "quota": 1000}
    assert "resets at 00:00 UTC" in caught.value.message


async def test_reading_is_never_refused_so_a_tenant_can_see_its_usage() -> None:
    s = _settings(ai_tenant_daily_token_quota=1)
    await enforce_ai_budget(_Req("GET"), _principal(), s, await _usage(10**6))


async def test_no_quota_means_no_check_and_other_tenants_are_unaffected() -> None:
    await enforce_ai_budget(_Req("POST"), _principal(), _settings(), await _usage(10**9))
    s = _settings(ai_tenant_token_quotas='{"7": 10}')
    # tenant 8 has used a lot but has no quota; tenant 7 is over its own
    await enforce_ai_budget(_Req("POST"), _principal(8), s, await _usage(10**6, tenant=8))
    with pytest.raises(RateLimitError):
        await enforce_ai_budget(_Req("POST"), _principal(7), s, await _usage(11))


async def test_the_figure_counts_only_this_tenant_and_is_cached_briefly() -> None:
    usage = await _usage(40)
    assert await tokens_used_today(usage, 7, now=100.0) == 40
    assert await tokens_used_today(usage, 8, now=100.0) == 0
    await usage.repository.record_usage(7, {"kind": "output", "quantity": 60, "unit": "tokens"})
    assert await tokens_used_today(usage, 7, now=110.0) == 40  # still the cached figure
    assert await tokens_used_today(usage, 7, now=131.0) == 100  # the cache expired
