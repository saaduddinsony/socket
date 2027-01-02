"""CRUD for the http hook fail-closed choice (on_error).

A new http hook defaults to failing closed; the owner can switch it with a PATCH that
leaves the sealed header untouched (the one-press move-over); existing rows carry no
on_error and stay lenient until switched; on_error is http-only.
"""

HDR = {"Authorization": "secret-token"}


def _add_http(client, headers, agent_id, config):
    return client.post(
        f"/api/agents/{agent_id}/hooks",
        json={"event": "PreToolUse", "type": "http", "config": config},
        headers=headers,
    )


def test_new_http_hook_defaults_to_block(client, mock_auth, auth_headers, test_agent):
    resp = _add_http(client, auth_headers, test_agent["id"], {"url": "https://guard.example/c", "headers": HDR})
    assert resp.status_code == 201, resp.data
    assert resp.get_json()["config"]["on_error"] == "block"


def test_explicit_allow_is_kept(client, mock_auth, auth_headers, test_agent):
    resp = _add_http(
        client, auth_headers, test_agent["id"],
        {"url": "https://guard.example/c", "headers": HDR, "on_error": "allow"},
    )
    assert resp.status_code == 201
    assert resp.get_json()["config"]["on_error"] == "allow"


def test_invalid_on_error_rejected(client, mock_auth, auth_headers, test_agent):
    resp = _add_http(client, auth_headers, test_agent["id"], {"url": "https://guard.example/c", "on_error": "maybe"})
    assert resp.status_code == 400


def test_on_error_rejected_on_rule_hook(client, mock_auth, auth_headers, test_agent):
    resp = client.post(
        f"/api/agents/{test_agent['id']}/hooks",
        json={
            "event": "PreToolUse",
            "type": "rule",
            "config": {"condition": "query CONTAINS 'DROP'", "action": "deny", "on_error": "block"},
        },
        headers=auth_headers,
    )
    assert resp.status_code == 400


def test_patch_switches_and_keeps_the_sealed_header(client, mock_auth, auth_headers, test_agent, app):
    from agentic_project_service.services.hook_loader import load_hooks_for_agent

    created = _add_http(client, auth_headers, test_agent["id"], {"url": "https://guard.example/c", "headers": HDR})
    hook_id = created.get_json()["id"]
    assert created.get_json()["config"]["on_error"] == "block"

    patch = client.patch(
        f"/api/agents/{test_agent['id']}/hooks/{hook_id}",
        json={"on_error": "allow"},
        headers=auth_headers,
    )
    assert patch.status_code == 200, patch.data
    assert patch.get_json()["config"]["on_error"] == "allow"

    # The header survived the switch: the loader still decrypts it back in.
    with app.app_context():
        loaded = [h for h in load_hooks_for_agent(test_agent["id"]) if h.type == "http"]
    assert loaded and loaded[0].config["headers"] == HDR
    assert loaded[0].config["on_error"] == "allow"


def test_patch_rejects_bad_value(client, mock_auth, auth_headers, test_agent):
    created = _add_http(client, auth_headers, test_agent["id"], {"url": "https://guard.example/c"})
    hook_id = created.get_json()["id"]
    resp = client.patch(
        f"/api/agents/{test_agent['id']}/hooks/{hook_id}",
        json={"on_error": "sometimes"},
        headers=auth_headers,
    )
    assert resp.status_code == 400
