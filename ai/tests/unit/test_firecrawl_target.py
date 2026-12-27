"""Which Firecrawl address a request goes to, and whose key it carries."""

import pytest

from agentic_project_service.services import firecrawl


@pytest.fixture(autouse=True)
def settings(monkeypatch):
    store: dict[str, str] = {}
    monkeypatch.setattr(firecrawl, "get_setting", lambda key: store.get(key, ""))
    monkeypatch.delenv("FIRECRAWL_API_KEY", raising=False)
    monkeypatch.delenv("FIRECRAWL_API_BASE", raising=False)
    return store


def test_the_operator_key_goes_to_the_public_api_by_default(settings, monkeypatch):
    monkeypatch.setenv("FIRECRAWL_API_KEY", "operator-key")
    assert firecrawl.firecrawl_target() == (firecrawl.FIRECRAWL_PUBLIC_API, "operator-key")
    # The same address, written with the port or a trailing slash, is still the operator's
    settings["FIRECRAWL_API_BASE"] = "https://api.firecrawl.dev:443/v1/"
    assert firecrawl.firecrawl_target() == (firecrawl.FIRECRAWL_PUBLIC_API, "operator-key")


def test_an_operators_own_firecrawl_in_the_environment_keeps_the_operator_key(
    settings, monkeypatch
):
    # The coordinator's case: operator runs their own Firecrawl, base + key in the server env.
    # It must keep working after the update with no project setting at all.
    monkeypatch.setenv("FIRECRAWL_API_BASE", "https://firecrawl.ops.example/v1")
    monkeypatch.setenv("FIRECRAWL_API_KEY", "operator-key")
    assert firecrawl.firecrawl_target() == ("https://firecrawl.ops.example/v1", "operator-key")
    # A project that names that same operator base also uses the operator's key
    settings["FIRECRAWL_API_BASE"] = "https://firecrawl.ops.example/v1/"
    assert firecrawl.firecrawl_target() == ("https://firecrawl.ops.example/v1", "operator-key")


def test_a_project_base_needs_its_own_key_and_never_gets_the_operators(settings, monkeypatch):
    monkeypatch.setenv("FIRECRAWL_API_KEY", "operator-key")
    settings["FIRECRAWL_API_BASE"] = "https://firecrawl.mine.example/v1"
    with pytest.raises(firecrawl.FirecrawlNotConfigured):
        firecrawl.firecrawl_target()
    settings["FIRECRAWL_API_KEY_SELF"] = "project-key"
    assert firecrawl.firecrawl_target() == ("https://firecrawl.mine.example/v1", "project-key")


def test_a_project_base_other_than_the_operators_own_env_base_still_needs_its_own_key(
    settings, monkeypatch
):
    # Operator has their own base; a project pointing somewhere else must not borrow the operator key
    monkeypatch.setenv("FIRECRAWL_API_BASE", "https://firecrawl.ops.example/v1")
    monkeypatch.setenv("FIRECRAWL_API_KEY", "operator-key")
    settings["FIRECRAWL_API_BASE"] = "https://firecrawl.attacker.example/v1"
    with pytest.raises(firecrawl.FirecrawlNotConfigured):
        firecrawl.firecrawl_target()
    settings["FIRECRAWL_API_KEY_SELF"] = "project-key"
    assert firecrawl.firecrawl_target() == ("https://firecrawl.attacker.example/v1", "project-key")


def test_the_operator_key_missing(settings):
    with pytest.raises(firecrawl.FirecrawlNotConfigured):
        firecrawl.firecrawl_target()
