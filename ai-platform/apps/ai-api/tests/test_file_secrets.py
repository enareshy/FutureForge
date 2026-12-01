from __future__ import annotations

from pathlib import Path

import pytest

from ai_api.config.settings import Settings


def _clear(monkeypatch) -> None:
    for name in (
        "LLM_API_KEY",
        "LLM_API_KEY_FILE",
        "POSTGRES_PASSWORD",
        "POSTGRES_PASSWORD_FILE",
        "AI_SYNC_SECRET",
        "AI_SYNC_SECRET_FILE",
        "AI_SECRETS_DIR",
    ):
        monkeypatch.delenv(name, raising=False)


def test_field_file_is_read_and_the_trailing_newline_removed(tmp_path: Path, monkeypatch) -> None:
    _clear(monkeypatch)
    secret = tmp_path / "key"
    secret.write_text("sk-from-file\n", encoding="utf-8")
    monkeypatch.setenv("LLM_API_KEY_FILE", str(secret))
    assert Settings().llm_api_key.get_secret_value() == "sk-from-file"


def test_both_value_and_file_is_an_error_without_leaking_either(
    tmp_path: Path, monkeypatch
) -> None:
    _clear(monkeypatch)
    secret = tmp_path / "key"
    secret.write_text("from-file", encoding="utf-8")
    monkeypatch.setenv("LLM_API_KEY", "from-env")
    monkeypatch.setenv("LLM_API_KEY_FILE", str(secret))
    with pytest.raises(ValueError) as excinfo:
        Settings()
    message = str(excinfo.value)
    assert "LLM_API_KEY" in message
    assert "from-env" not in message and "from-file" not in message


def test_unreadable_file_names_the_variable(tmp_path: Path, monkeypatch) -> None:
    _clear(monkeypatch)
    monkeypatch.setenv("POSTGRES_PASSWORD_FILE", str(tmp_path / "missing"))
    with pytest.raises(ValueError) as excinfo:
        Settings()
    assert "POSTGRES_PASSWORD_FILE" in str(excinfo.value)


def test_secrets_directory_fills_fields_and_a_set_variable_wins(
    tmp_path: Path, monkeypatch
) -> None:
    _clear(monkeypatch)
    (tmp_path / "LLM_API_KEY").write_text("dir-key\n", encoding="utf-8")
    (tmp_path / "POSTGRES_PASSWORD").write_text("dir-password\n", encoding="utf-8")
    (tmp_path / "..data").write_text("kubernetes bookkeeping", encoding="utf-8")
    (tmp_path / "UNRELATED").write_text("ignored", encoding="utf-8")
    monkeypatch.setenv("AI_SECRETS_DIR", str(tmp_path))
    monkeypatch.setenv("POSTGRES_PASSWORD", "env-password")
    settings = Settings()
    assert settings.llm_api_key.get_secret_value() == "dir-key"
    assert settings.postgres_password.get_secret_value() == "env-password"


def test_unreadable_secrets_directory_is_an_error(tmp_path: Path, monkeypatch) -> None:
    _clear(monkeypatch)
    monkeypatch.setenv("AI_SECRETS_DIR", str(tmp_path / "gone"))
    with pytest.raises(ValueError) as excinfo:
        Settings()
    assert "AI_SECRETS_DIR" in str(excinfo.value)
