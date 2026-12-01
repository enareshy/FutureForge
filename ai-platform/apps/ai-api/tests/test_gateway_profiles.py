from __future__ import annotations

from ai_api.config.settings import Settings
from ai_api.infrastructure.providers.registry import build_default_registry


def test_bedrock_profile_uses_the_workload_identity_and_the_region() -> None:
    settings = Settings(
        ai_env="development",
        llm_provider="bedrock",
        llm_api_key="not-used",
        llm_aws_region="ap-south-1",
        llm_chat_model="bedrock/apac.anthropic.example-model",
    )
    registry = build_default_registry(settings)
    provider, spec = registry.llm("bedrock/apac.anthropic.example-model")
    assert spec.provider_code == "bedrock"
    params = provider._auth_params()
    assert params == {"aws_region_name": "ap-south-1"}, "no API key is passed for ambient auth"


def test_local_profile_points_at_the_self_hosted_server() -> None:
    settings = Settings(
        ai_env="development",
        llm_provider="hosted_vllm",
        llm_base_url="http://vllm.models:8000/v1",
        llm_chat_model="hosted_vllm/local-chat",
        llm_embedding_model="hosted_vllm/local-embed",
    )
    registry = build_default_registry(settings)
    chat, _ = registry.llm("hosted_vllm/local-chat")
    embed, _ = registry.embedding("hosted_vllm/local-embed")
    assert chat._auth_params() == {"base_url": "http://vllm.models:8000/v1"}
    assert embed is chat
