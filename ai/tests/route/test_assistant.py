"""The model behind the dashboard's assistant, asked through a stand-in provider."""

import json

import pytest

from tests.support import stand_in_model

TOOL = {
    "type": "function",
    "function": {
        "name": "list_tables",
        "description": "Tables",
        "parameters": {"type": "object", "properties": {"schema": {"type": "string"}}},
    },
}
URL = "/api/copilot/assistant"


@pytest.fixture
def provider(monkeypatch):
    for name in ("ANTHROPIC_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"):
        monkeypatch.delenv(name, raising=False)
    server = stand_in_model.serve()
    base = f"http://127.0.0.1:{server.server_address[1]}/v1"
    monkeypatch.setenv("OPENAI_API_KEY", "sk-of-the-project")
    monkeypatch.setenv("OPENAI_API_BASE", base)
    monkeypatch.setenv("OPENAI_BASE_URL", base)
    stand_in_model.forget()
    yield server
    server.shutdown()


def step(client, headers, message, **more):
    body = {"messages": [{"role": "user", "content": message}], **more}
    return client.post(f"{URL}/step", headers=headers, json=body)


def events(response):
    lines = response.get_data(as_text=True).splitlines()
    return [json.loads(line[6:]) for line in lines if line.startswith("data: ")]


def test_text_arrives_in_pieces_and_names_the_model(client, mock_auth, auth_headers, provider):
    response = step(client, auth_headers, "Hello")
    assert response.mimetype == "text/event-stream"
    got = events(response)
    assert [e["event"] for e in got[:2]] == ["delta", "delta"]
    assert "".join(e["text"] for e in got if e["event"] == "delta") == "I found nothing about that."
    assert got[-1] == {"event": "done", "model": "gpt-5.2", "finish": "stop"}
    assert stand_in_model.seen()[-1]["key"] == "sk-of-the-project"


def test_a_tool_call_is_handed_back_and_not_run(client, mock_auth, auth_headers, provider):
    got = events(step(client, auth_headers, 'use list_tables {"schema": "public"}', tools=[TOOL]))
    [called] = [e for e in got if e["event"] == "tool_calls"]
    assert called["calls"] == [
        {"id": "call_0", "name": "list_tables", "arguments": '{"schema": "public"}'}
    ]
    assert got[-1]["finish"] == "tool_calls"


def test_without_a_key_it_says_so_and_calls_nobody(
    client, mock_auth, auth_headers, provider, monkeypatch
):
    monkeypatch.delenv("OPENAI_API_KEY")
    response = step(client, auth_headers, "Hello")
    assert response.status_code == 409
    assert response.get_json()["code"] == "no_model"
    known = client.get(f"{URL}/models", headers=auth_headers).get_json()
    assert known["auto"] is None
    assert not any(m["available"] for m in known["models"])
    assert stand_in_model.seen() == []


def test_a_model_without_its_own_key_is_not_swapped_for_another(
    client, mock_auth, auth_headers, provider
):
    response = step(client, auth_headers, "Hello", model="claude-sonnet-5-5")
    assert (response.status_code, response.get_json()["code"]) == (409, "no_key_for_model")
    response = step(client, auth_headers, "Hello", model="some/other-model")
    assert (response.status_code, response.get_json()["code"]) == (400, "unknown_model")


def test_an_error_of_the_provider_does_not_repeat_the_key(
    client, mock_auth, auth_headers, provider, caplog
):
    response = step(client, auth_headers, "say the key")
    text = response.get_data(as_text=True)
    assert events(response)[-1]["code"] == "key_refused"
    assert "sk-of-the-project" not in text
    assert "sk-of-the-project" not in caplog.text


@pytest.mark.parametrize(
    "body",
    [
        None,
        [],
        {"messages": []},
        {"messages": [{"role": "root", "content": "x"}]},
        {"messages": ["x"]},
        {"messages": [{"role": "user", "content": "x"}], "tools": ["x"]},
        {"messages": [{"role": "user", "content": "x"}] * 201},
        {"messages": [{"role": "user", "content": "x" * 600_001}]},
    ],
)
def test_a_bad_request_is_refused(client, mock_auth, auth_headers, provider, body):
    response = client.post(f"{URL}/step", headers=auth_headers, json=body)
    assert response.status_code == 400
    assert stand_in_model.seen() == []


@pytest.mark.parametrize("role", ["anon", "authenticated"])
def test_only_the_service_role_may_ask(client, provider, role):
    import jwt

    token = jwt.encode({"role": role, "sub": "x"}, "not-the-secret", algorithm="HS256")
    headers = {"Authorization": f"Bearer {token}"}
    assert client.get(f"{URL}/models", headers=headers).status_code in (401, 403)
    assert step(client, headers, "Hello").status_code in (401, 403)
    assert client.get(f"{URL}/models").status_code in (401, 403)
    assert stand_in_model.seen() == []
