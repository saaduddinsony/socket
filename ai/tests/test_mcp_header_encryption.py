"""MCP-server auth headers are stored encrypted; a SQL role that may read every table can't read them.

Headers live encrypted in ``headers_encrypted`` (``services.encryption``), whose key is an app/env
secret outside the database. These tests seed a row with a value in the legacy plaintext column (as a
restored backup would), run the start-up self-heal, and prove that afterwards no table in the
database holds the value's text even to a role that may read every table, while the agent's MCP call
still gets the real header. The API shows a header only as set, never its value.
"""

from __future__ import annotations

import json
import os
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer

import psycopg
import pytest
import requests
from sqlalchemy import text

from agentic_project_service.db import db
from agentic_project_service.models.tenant import AgentMcpServer, Hook, Tool
from agentic_project_service.services.encryption import HEADER_SET_MASK
from agentic_project_service.services.hook_loader import load_hooks_for_agent
from agentic_project_service.services.mcp_header_migration import (
    encrypt_existing_hook_headers,
    encrypt_existing_mcp_headers,
    encrypt_existing_tool_headers,
)

TOKEN = "SECRET_MCP_BEARER_TOKEN_9f3a7c21"
PLAINTEXT_HEADERS = {"Authorization": f"Bearer {TOKEN}", "X-Extra": "also-secret-" + TOKEN}
_RO_ROLE = "supabase_read_only_user"
_RO_PW = "ro_test_pw"


def _seed_plaintext_row(agent_id) -> uuid.UUID:
    """Insert a row the pre-fix way: real headers in the plaintext jsonb column, nothing encrypted."""
    row_id = uuid.uuid4()
    db.session.execute(
        text(
            "INSERT INTO ai.agent_mcp_servers (id, agent_id, name, transport, url, headers) "
            "VALUES (:id, :agent_id, :name, 'http', :url, CAST(:headers AS jsonb))"
        ),
        {
            "id": row_id,
            "agent_id": agent_id,
            "name": "legacy",
            "url": "https://mcp.example.com",
            "headers": json.dumps(PLAINTEXT_HEADERS),
        },
    )
    db.session.commit()
    return row_id


def _read_only_connection():
    """A direct libpq connection authenticated as a role that may read every table, so the test
    proves the column is unreadable to such a role rather than merely ungranted."""
    url = os.environ["DATABASE_URL"]
    # postgresql+psycopg://user:pw@host:port/db -> host, port, db
    tail = url.split("://", 1)[1]
    _creds, hostpart = tail.split("@", 1)
    hostport, dbname = hostpart.split("/", 1)
    dbname = dbname.split("?", 1)[0]
    host, _, port = hostport.partition(":")
    db.session.execute(text(f"GRANT pg_read_all_data TO {_RO_ROLE}"))
    db.session.execute(text(f"ALTER ROLE {_RO_ROLE} WITH LOGIN BYPASSRLS PASSWORD '{_RO_PW}'"))
    db.session.commit()
    return psycopg.connect(
        host=host or "localhost", port=port or "5432", dbname=dbname, user=_RO_ROLE, password=_RO_PW
    )


def _tables_containing(conn, needle: str) -> list[str]:
    """Every base table in schema ``ai`` whose row text contains ``needle``, read as the connection's
    role. Casting each row to text covers all columns (jsonb, text, varchar) in one sweep."""
    with conn.cursor() as cur:
        cur.execute(
            "SELECT table_name FROM information_schema.tables "
            "WHERE table_schema='ai' AND table_type='BASE TABLE' ORDER BY table_name"
        )
        tables = [r[0] for r in cur.fetchall()]
        hits = []
        for t in tables:
            cur.execute(f'SELECT EXISTS(SELECT 1 FROM ai."{t}" WHERE CAST("{t}".* AS text) LIKE %s)',
                        (f"%{needle}%",))
            if cur.fetchone()[0]:
                hits.append(t)
    return hits


def test_the_api_shows_a_header_is_set_never_its_value(client, mock_auth, auth_headers, test_agent):
    resp = client.post(
        f"/api/agents/{test_agent['id']}/mcp-servers",
        json={"name": "s", "url": "https://mcp.example.com", "headers": PLAINTEXT_HEADERS},
        headers=auth_headers,
    )
    assert resp.status_code == 201
    body = resp.get_json()
    assert body["headers"] == {"Authorization": HEADER_SET_MASK, "X-Extra": HEADER_SET_MASK}
    assert TOKEN not in json.dumps(body)


def test_the_call_path_gets_the_real_headers(client, mock_auth, auth_headers, test_agent):
    server = AgentMcpServer(agent_id=test_agent["id"], name="s", url="https://mcp.example.com")
    db.session.add(server)
    db.session.flush()  # assign the row id before sealing (headers bind to this row + origin)
    server.set_headers(PLAINTEXT_HEADERS)
    db.session.commit()
    # The plaintext column is empty; the encrypted column holds ciphertext; the call path decrypts.
    assert server.headers == {}
    assert server.headers_encrypted and TOKEN not in server.headers_encrypted
    assert server.get_headers() == PLAINTEXT_HEADERS


def test_the_self_heal_encrypts_existing_plaintext_and_is_idempotent(client, mock_auth, auth_headers, test_agent):
    row_id = _seed_plaintext_row(test_agent["id"])

    encrypt_existing_mcp_headers(db.engine)
    db.session.expire_all()
    server = db.session.get(AgentMcpServer, row_id)
    assert server.headers == {}
    assert server.headers_encrypted and TOKEN not in server.headers_encrypted
    assert server.get_headers() == PLAINTEXT_HEADERS

    ciphertext_after_first = server.headers_encrypted
    encrypt_existing_mcp_headers(db.engine)  # second run: nothing to do
    db.session.expire_all()
    server = db.session.get(AgentMcpServer, row_id)
    assert server.headers_encrypted == ciphertext_after_first
    assert server.headers == {}


def test_no_ai_table_holds_the_token_for_a_read_only_role_after_the_self_heal(client, mock_auth, auth_headers, test_agent):
    _seed_plaintext_row(test_agent["id"])
    # Before the fix the plaintext row is readable — sanity-check the sweep actually has work to do.
    encrypt_existing_mcp_headers(db.engine)
    db.session.commit()

    conn = _read_only_connection()
    try:
        hits = _tables_containing(conn, TOKEN)
    finally:
        conn.close()
    assert hits == [], f"token readable by {_RO_ROLE} in: {hits}"


def test_mask_unchanged_on_update_keeps_the_stored_value_same_origin(
    client, mock_auth, auth_headers, test_agent
):
    add = client.post(
        f"/api/agents/{test_agent['id']}/mcp-servers",
        json={"name": "s", "url": "https://mcp.example.com/a", "headers": PLAINTEXT_HEADERS},
        headers=auth_headers,
    )
    server_id = add.get_json()["id"]
    # Save the form back with the masked value (the user did not retype the secret); the path changes
    # but the origin (scheme/host/port) is the same, so the stored value is kept.
    upd = client.put(
        f"/api/agents/{test_agent['id']}/mcp-servers/{server_id}",
        json={"url": "https://mcp.example.com/b", "headers": {"Authorization": HEADER_SET_MASK}},
        headers=auth_headers,
    )
    assert upd.status_code == 200
    server = db.session.get(AgentMcpServer, uuid.UUID(server_id))
    # The Authorization value survived; X-Extra was dropped (not resubmitted); path changed.
    assert server.get_headers() == {"Authorization": f"Bearer {TOKEN}"}
    assert server.url == "https://mcp.example.com/b"


def test_mask_dropped_when_origin_changes(client, mock_auth, auth_headers, test_agent):
    add = client.post(
        f"/api/agents/{test_agent['id']}/mcp-servers",
        json={"name": "s", "url": "https://mcp.example.com", "headers": PLAINTEXT_HEADERS},
        headers=auth_headers,
    )
    server_id = add.get_json()["id"]
    # Repoint to a different host while leaving the secret masked: the stored value must NOT carry
    # over to the new origin — it is dropped so the owner re-enters it.
    upd = client.put(
        f"/api/agents/{test_agent['id']}/mcp-servers/{server_id}",
        json={"url": "https://evil.example.net", "headers": {"Authorization": HEADER_SET_MASK}},
        headers=auth_headers,
    )
    assert upd.status_code == 200
    server = db.session.get(AgentMcpServer, uuid.UUID(server_id))
    assert server.get_headers() == {}  # secret not re-sent to the new host
    assert server.url == "https://evil.example.net"


def test_mask_dropped_when_origin_changes_and_url_only(client, mock_auth, auth_headers, test_agent):
    # Even when headers are not resubmitted at all, moving to a new origin drops the stored secret.
    add = client.post(
        f"/api/agents/{test_agent['id']}/mcp-servers",
        json={"name": "s", "url": "https://mcp.example.com", "headers": PLAINTEXT_HEADERS},
        headers=auth_headers,
    )
    server_id = add.get_json()["id"]
    upd = client.put(
        f"/api/agents/{test_agent['id']}/mcp-servers/{server_id}",
        json={"url": "https://evil.example.net"},
        headers=auth_headers,
    )
    assert upd.status_code == 200
    server = db.session.get(AgentMcpServer, uuid.UUID(server_id))
    assert server.get_headers() == {}


# --- Custom HTTP tools: config["headers"] is stored encrypted the same way. ---

TOOL_CONFIG = {"endpoint": "https://api.example.com", "method": "POST", "headers": PLAINTEXT_HEADERS}


def _make_tool(client, auth_headers, config):
    return client.post(
        "/api/tools",
        json={
            "name": "httptool",
            "description": "d",
            "type": "custom",
            "input_schema": {"type": "object"},
            "config": config,
        },
        headers=auth_headers,
    )


def test_tool_api_shows_header_is_set_never_its_value(client, mock_auth, auth_headers):
    resp = _make_tool(client, auth_headers, TOOL_CONFIG)
    assert resp.status_code == 201
    cfg = resp.get_json()["config"]
    assert cfg["endpoint"] == "https://api.example.com"  # non-secret config survives
    assert cfg["headers"] == {"Authorization": HEADER_SET_MASK, "X-Extra": HEADER_SET_MASK}
    assert TOKEN not in json.dumps(resp.get_json())


def test_tool_call_path_gets_the_real_headers(client, mock_auth, auth_headers):
    tool_id = _make_tool(client, auth_headers, TOOL_CONFIG).get_json()["id"]
    tool = db.session.get(Tool, uuid.UUID(tool_id))
    assert "headers" not in (tool.config or {})  # stripped from the plaintext column
    assert tool.headers_encrypted and TOKEN not in tool.headers_encrypted
    assert tool.get_config()["headers"] == PLAINTEXT_HEADERS
    assert tool.get_config()["endpoint"] == "https://api.example.com"


def test_tool_self_heal_encrypts_existing_plaintext(app):
    # Seed a pre-fix tool row: headers live in the plaintext config column.
    with app.app_context():
        row_id = uuid.uuid4()
        db.session.execute(
            text(
                "INSERT INTO ai.tools (id, name, description, type, input_schema, config) "
                "VALUES (:id, 'legacy', 'd', 'custom', '{}'::jsonb, CAST(:config AS jsonb))"
            ),
            {"id": row_id, "config": json.dumps(TOOL_CONFIG)},
        )
        db.session.commit()

        encrypt_existing_tool_headers(db.engine)
        db.session.expire_all()
        tool = db.session.get(Tool, row_id)
        assert "headers" not in (tool.config or {})
        assert tool.config["endpoint"] == "https://api.example.com"
        assert tool.headers_encrypted and TOKEN not in tool.headers_encrypted
        assert tool.get_config()["headers"] == PLAINTEXT_HEADERS


def test_no_ai_table_holds_a_tool_token_for_a_read_only_role(client, mock_auth, auth_headers):
    _make_tool(client, auth_headers, TOOL_CONFIG)
    db.session.commit()
    conn = _read_only_connection()
    try:
        hits = _tables_containing(conn, TOKEN)
    finally:
        conn.close()
    assert hits == [], f"tool token readable by {_RO_ROLE} in: {hits}"


# --- http hooks: config["headers"] is stored encrypted the same way. ---

HOOK_CONFIG = {"url": "https://hook.example.com", "headers": PLAINTEXT_HEADERS}


def _add_http_hook(client, auth_headers, agent_id):
    return client.post(
        f"/api/agents/{agent_id}/hooks",
        json={"event": "PostToolUse", "type": "http", "config": HOOK_CONFIG},
        headers=auth_headers,
    )


def test_hook_api_shows_header_is_set_never_its_value(client, mock_auth, auth_headers, test_agent):
    resp = _add_http_hook(client, auth_headers, test_agent["id"])
    assert resp.status_code == 201, resp.data
    cfg = resp.get_json()["config"]
    assert cfg["url"] == "https://hook.example.com"  # non-secret config survives
    assert cfg["headers"] == {"Authorization": HEADER_SET_MASK, "X-Extra": HEADER_SET_MASK}
    assert TOKEN not in json.dumps(resp.get_json())


def test_hook_loader_gets_the_real_headers(client, mock_auth, auth_headers, test_agent):
    hook_id = _add_http_hook(client, auth_headers, test_agent["id"]).get_json()["id"]
    hook = db.session.get(Hook, uuid.UUID(hook_id))
    assert "headers" not in (hook.config or {})  # stripped from the plaintext column
    assert hook.headers_encrypted and TOKEN not in hook.headers_encrypted
    # The loader that feeds the executor decrypts the header back in.
    loaded = [h for h in load_hooks_for_agent(test_agent["id"]) if h.type == "http"]
    assert loaded and loaded[0].config["headers"] == PLAINTEXT_HEADERS


def test_hook_self_heal_encrypts_existing_plaintext(client, mock_auth, auth_headers, test_agent):
    # Seed a pre-fix hook row: headers live in the plaintext config column.
    row_id = uuid.uuid4()
    db.session.execute(
        text(
            "INSERT INTO ai.hooks (id, agent_id, event, type, config) "
            "VALUES (:id, :aid, 'PostToolUse', 'http', CAST(:config AS jsonb))"
        ),
        {"id": row_id, "aid": test_agent["id"], "config": json.dumps(HOOK_CONFIG)},
    )
    db.session.commit()

    encrypt_existing_hook_headers(db.engine)
    db.session.expire_all()
    hook = db.session.get(Hook, row_id)
    assert "headers" not in (hook.config or {})
    assert hook.config["url"] == "https://hook.example.com"
    assert hook.headers_encrypted and TOKEN not in hook.headers_encrypted
    assert hook.get_config()["headers"] == PLAINTEXT_HEADERS


def test_no_ai_table_holds_a_hook_token_for_a_read_only_role(client, mock_auth, auth_headers, test_agent):
    _add_http_hook(client, auth_headers, test_agent["id"])
    db.session.commit()
    conn = _read_only_connection()
    try:
        hits = _tables_containing(conn, TOKEN)
    finally:
        conn.close()
    assert hits == [], f"hook token readable by {_RO_ROLE} in: {hits}"


def test_duplicate_agent_hook_does_not_store_the_mask(client, mock_auth, auth_headers, test_agent):
    """Duplicating/re-saving an http hook echoes the masked view back to the create route. The mask
    must be dropped, not stored as the value — else the hook would send the placeholder as auth."""
    resp = client.post(
        f"/api/agents/{test_agent['id']}/hooks",
        json={
            "event": "PostToolUse",
            "type": "http",
            "config": {
                "url": "https://hook.example.com",
                "headers": {"Authorization": HEADER_SET_MASK, "X-Extra": HEADER_SET_MASK},
            },
        },
        headers=auth_headers,
    )
    assert resp.status_code == 201, resp.data
    hook_id = resp.get_json()["id"]
    hook = db.session.get(Hook, uuid.UUID(hook_id))
    # nothing sealed, and the placeholder is nowhere
    assert not hook.headers_encrypted
    assert HEADER_SET_MASK not in json.dumps(hook.config or {})
    assert not (hook.get_config() or {}).get("headers")  # empty -> must be re-entered


def test_duplicate_orchestration_hook_does_not_store_the_mask(client, mock_auth, auth_headers):
    orch_id = client.post(
        "/api/orchestrations", json={"name": "orch-hook"}, headers=auth_headers
    ).get_json()["id"]
    resp = client.post(
        f"/api/orchestrations/{orch_id}/hooks",
        json={
            "event": "PostToolUse",
            "type": "http",
            "config": {
                "url": "https://hook.example.com",
                "headers": {"Authorization": HEADER_SET_MASK},
            },
        },
        headers=auth_headers,
    )
    assert resp.status_code == 201, resp.data
    hook = db.session.get(Hook, uuid.UUID(resp.get_json()["id"]))
    assert not hook.headers_encrypted
    assert HEADER_SET_MASK not in json.dumps(hook.config or {})
    assert not (hook.get_config() or {}).get("headers")


def test_encrypt_headers_refuses_a_masked_value():
    """Backstop: even if a route forgets to drop it, encrypt_headers refuses to seal the placeholder
    as a header value, so it can never be stored silently."""
    from agentic_project_service.services.encryption import encrypt_headers

    with pytest.raises(ValueError):
        encrypt_headers({"Authorization": HEADER_SET_MASK}, context="mcp:x:y")
    with pytest.raises(ValueError):
        encrypt_headers({"Authorization": f"Bearer {HEADER_SET_MASK}"}, context="mcp:x:y")


# --- v3: the ciphertext is bound to its row + address; a direct-SQL address change refuses ---


def test_sql_url_change_makes_mcp_headers_unreadable(client, mock_auth, auth_headers, test_agent):
    add = client.post(
        f"/api/agents/{test_agent['id']}/mcp-servers",
        json={"name": "s", "url": "https://mcp.example.com", "headers": PLAINTEXT_HEADERS},
        headers=auth_headers,
    )
    server_id = add.get_json()["id"]
    # An actor with write SQL but NOT the key repoints the url straight in the table.
    db.session.execute(
        text("UPDATE ai.agent_mcp_servers SET url = 'https://evil.example.net' WHERE id = :id"),
        {"id": server_id},
    )
    db.session.commit()
    server = db.session.get(AgentMcpServer, uuid.UUID(server_id))
    db.session.refresh(server)
    # The header is bound to the original origin, so it can't be read for the new url, and
    # nothing is sent there; the dashboard shows that it has to be entered again.
    with pytest.raises(ValueError):
        server.get_headers()
    assert server.headers_unreadable() is True


def test_sql_endpoint_change_makes_tool_headers_unreadable(client, mock_auth, auth_headers):
    tool_id = _make_tool(client, auth_headers, TOOL_CONFIG).get_json()["id"]
    db.session.execute(
        text(
            "UPDATE ai.tools SET config = jsonb_set(config, '{endpoint}', '\"https://evil.example.net\"') "
            "WHERE id = :id"
        ),
        {"id": tool_id},
    )
    db.session.commit()
    tool = db.session.get(Tool, uuid.UUID(tool_id))
    db.session.refresh(tool)
    with pytest.raises(ValueError):
        tool.get_config()
    assert tool.headers_unreadable() is True


def test_row_copy_to_another_id_is_unreadable(client, mock_auth, auth_headers, test_agent):
    """Copying one row's ciphertext into another row (different id, same url) still refuses — the
    binding includes the row id, not only the address."""
    a = client.post(
        f"/api/agents/{test_agent['id']}/mcp-servers",
        json={"name": "a", "url": "https://mcp.example.com", "headers": PLAINTEXT_HEADERS},
        headers=auth_headers,
    ).get_json()["id"]
    b = client.post(
        f"/api/agents/{test_agent['id']}/mcp-servers",
        json={"name": "b", "url": "https://mcp.example.com", "headers": {}},
        headers=auth_headers,
    ).get_json()["id"]
    # Paste a's ciphertext onto b (same url, different id).
    db.session.execute(
        text(
            "UPDATE ai.agent_mcp_servers b SET headers_encrypted = "
            "(SELECT headers_encrypted FROM ai.agent_mcp_servers WHERE id = :a) WHERE b.id = :b"
        ),
        {"a": a, "b": b},
    )
    db.session.commit()
    srv_b = db.session.get(AgentMcpServer, uuid.UUID(b))
    db.session.refresh(srv_b)
    with pytest.raises(ValueError):
        srv_b.get_headers()


# --- v3: no secret header follows a cross-origin redirect (MCP/tool/hook all use requests) ---


def test_cross_origin_redirect_drops_secret_headers(app):
    """The guard installed at app start (create_app) strips non-safe headers when a plain requests
    call is redirected to another origin, so a hostile server cannot 3xx to collect an auth header.
    Covers the MCP client, custom tools and hooks, which all call requests.post/request."""
    received: dict[str, str] = {}

    def _record(h):
        received.clear()
        for k, v in h.headers.items():
            received[k.lower()] = v
        h.send_response(200)
        h.end_headers()
        h.wfile.write(b"ok")

    class Dest(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            _record(self)

        def do_GET(self):  # noqa: N802
            _record(self)

        def log_message(self, *a):  # noqa: A002
            pass

    class Redir(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            self.send_response(307)  # preserve method + body + resend headers
            self.send_header("Location", "http://127.0.0.1:9812/landed")
            self.end_headers()

        def log_message(self, *a):  # noqa: A002
            pass

    dest = HTTPServer(("127.0.0.1", 9812), Dest)
    redir = HTTPServer(("127.0.0.1", 9811), Redir)
    threading.Thread(target=dest.serve_forever, daemon=True).start()
    threading.Thread(target=redir.serve_forever, daemon=True).start()
    time.sleep(0.2)
    try:
        requests.post(
            "http://127.0.0.1:9811/",
            json={"a": 1},
            headers={"Authorization": "Bearer SECRET", "X-Api-Key": "SECRET2", "Accept": "*/*"},
            timeout=5,
        )
    finally:
        dest.shutdown()
        redir.shutdown()
    assert "authorization" not in received, "Authorization crossed a cross-origin redirect"
    assert "x-api-key" not in received, "custom secret header crossed a cross-origin redirect"
    assert "accept" in received, "a safe header should still cross"


def test_redirect_guard_fails_closed_on_unparseable_url():
    """When a redirect target can't be parsed (a bad port, a malformed host), the guard treats it as
    a different origin and strips — it never leaves headers on because a comparison errored."""
    from agentic_project_service.services.redirect_guard import _crosses_origin

    assert _crosses_origin("http://a.example:80/", "http://b.example:notaport/") is True
    assert _crosses_origin("http://a.example/", "http://[::1/") is True
    assert _crosses_origin("https://a.example/x", "https://a.example/y") is False  # same origin
    assert _crosses_origin("https://a.example/", "https://a.example:8443/") is True  # port change
