"""Provider keys of one run: what is accepted and where they must never show."""

import logging

import pytest
from psycopg.types.json import Jsonb

from agentic_project_service.services import run_provider_keys as keys
from agentic_project_service.services.ai_provider_keys_resolver import run_key_kwargs
from agentic_project_service.services.run_request import BoundStream, install_redaction

KEY = "sk-" + "one-run-0123456789"


def test_known_providers_and_the_gemini_alias():
    found, error = keys.parse_run_provider_keys(
        {"provider_keys": {"openai": f" {KEY} ", "gemini": KEY}}
    )
    assert error is None and found == {"openai": KEY, "google": KEY}
    assert keys.parse_run_provider_keys({}) == ({}, None)


@pytest.mark.parametrize(
    "value",
    [[], {}, "x", {KEY: "x"}, {"openai": ""}, {"openai": 5}, {"openai": f"{KEY}\nX: y"},
     {"openai": "short"}, {"openai": "k" * 600}, {"google": KEY, "gemini": KEY}, {"openai": f"a b {KEY}"}],
)  # fmt: skip
def test_errors_never_repeat_what_was_sent(value):
    found, error = keys.parse_run_provider_keys({"provider_keys": value})
    assert found == {} and error
    assert KEY not in error


def test_the_key_counts_for_its_provider_and_ends_with_the_run():
    with keys.run_provider_keys({"openai": KEY}):
        assert run_key_kwargs("gpt-4o") == {"api_key": KEY}
        assert run_key_kwargs("claude-sonnet-4-5") == {}
    assert run_key_kwargs("gpt-4o") == {}


def test_redaction_goes_to_any_depth():
    value = {"a": [f"x {KEY}", (KEY, 1)], KEY: None}
    assert keys.redact(value, {"openai": KEY}) == {
        "a": [f"x {keys.REDACTED}", (keys.REDACTED, 1)],
        keys.REDACTED: None,
    }
    assert keys.redact(value) is value, "a run without keys pays nothing"


def test_a_key_inside_another_is_fully_removed():
    assert keys.redact(KEY + "-long", {"openai": KEY, "google": KEY + "-long"}) == keys.REDACTED


def test_statement_values_and_json_columns():
    with keys.run_provider_keys({"openai": KEY}):
        clean = keys.redact_statement_values(
            [{"e": f"bad {KEY}", "j": Jsonb({"k": [KEY]}), "n": 1}]
        )
    assert clean[0]["e"] == f"bad {keys.REDACTED}" and clean[0]["n"] == 1
    assert clean[0]["j"].obj == {"k": [keys.REDACTED]}


def test_log_lines_and_tracebacks(caplog):
    install_redaction()
    logger = logging.getLogger("some.library")
    with keys.run_provider_keys({"openai": KEY}):
        logger.warning("Bearer %s", KEY)
        try:
            raise ValueError(f"Incorrect API key provided: {KEY}")
        except ValueError:
            logger.exception("call failed")
    assert KEY not in caplog.text
    assert caplog.text.count(keys.REDACTED) >= 2
    assert "ValueError" in caplog.text


def test_a_stream_works_with_the_keys_and_does_not_leak_them():
    seen = []

    def body():
        try:
            seen.append(keys.get_run_provider_keys())
            yield f"data: {KEY}\n\n"
            yield b"data: \xff " + KEY.encode()
        finally:
            seen.append(keys.get_run_provider_keys())

    stream = BoundStream(body(), {"openai": KEY})
    assert next(stream) == f"data: {keys.REDACTED}\n\n"
    assert keys.get_run_provider_keys() == {}
    assert next(stream) == b"data: \xff " + keys.REDACTED.encode()
    stream.close()
    assert seen == [{"openai": KEY}] * 2, "also when the reader leaves early"
