from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

from ai_api.schemas.search import SearchFilter, SearchMode, SearchRequest

__all__ = ["RagQueryRequest", "SearchRequest"]


class RagQueryRequest(BaseModel):
    """A RAG question, optionally narrowed by Stage 4 search mode/filters.

    ``mode`` and ``filters`` default to the Stage 3 behaviour (hybrid retrieval,
    no filters) so existing callers are unaffected. Filters are allowlisted and
    applied to already-authorized candidates inside the retrieval service; they
    can only narrow scope, never widen it.

    ``scope`` selects a server-defined knowledge scope. ``None`` (the default) is
    the normal behaviour. ``"help"`` restricts retrieval to the Help knowledge
    source; the restriction is enforced inside the retrieval service on top of
    tenant, ACL and classification checks and cannot be changed by ``filters``.
    Any other value is rejected with HTTP 422.
    """

    query: str = Field(min_length=1, max_length=4000)
    limit: int = Field(default=5, ge=1, le=20)
    model: str | None = Field(default=None, max_length=200)
    mode: SearchMode = "hybrid"
    filters: list[SearchFilter] = Field(default_factory=list, max_length=20)
    scope: Literal["help"] | None = None
