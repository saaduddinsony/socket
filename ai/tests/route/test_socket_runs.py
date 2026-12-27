"""Socket's own run features through the real engine, with a stand-in model.

Nothing is patched between the request and the model provider: the agents, the
tools, the search in Postgres and the storing of the run are the real ones. The
provider is tests/support/stand_in_model.py, and page texts come from a dict.
"""

import json
import logging
import uuid

import pytest
from sqlalchemy import text

from agentic_project_service.db import db
from tests.support import stand_in_model

BASE = {
    4: "Returns. A customer may return a blender within 30 days of delivery.",
    5: "Shipping. Parcels leave the warehouse in Dhaka every morning at 9.",
    6: "Warranty. Every blender has a warranty of 24 months.",
}
PRICES = {
    1: "Prices. The blender costs 4500 taka in every shop.",
    2: "Discounts. Teachers pay 10 percent less for a kettle.",
}
_APP = None
RUN_KEY = "sk-" + "run-only-0123456789abcdef"


@pytest.fixture(scope="module")
def model():
    server = stand_in_model.serve()
    yield f"http://127.0.0.1:{server.server_address[1]}/v1"
    server.shutdown()


@pytest.fixture(autouse=True)
def _setup(app, model, monkeypatch, mocker):
    monkeypatch.setattr(f"{__name__}._APP", app)
    stand_in_model.forget()
    monkeypatch.setenv("OPENAI_API_KEY", "sk-project-key-000000")
    monkeypatch.setenv("OPENAI_API_BASE", model)
    monkeypatch.setenv("OPENAI_BASE_URL", model)
    monkeypatch.setenv("AGENT_LLM_STREAMING_ENABLED", "true")
    texts = {f"base/{p}": t for p, t in BASE.items()} | {
        f"prices/{p}": t for p, t in PRICES.items()
    }
    storage = mocker.Mock()
    storage.download_from_path.side_effect = lambda path: texts[path].encode()
    mocker.patch("agentic_project_service.services.storage.get_storage", return_value=storage)


def _sql(statement, **params):
    with _APP.app_context(), db.engine.begin() as connection:
        result = connection.execute(text(statement), params)
        return result.fetchall() if result.returns_rows else None


def _document(kb, name, pages):
    source, indexed, chunk = (str(uuid.uuid4()) for _ in range(3))
    prefix = name.split(".")[0]
    records = [{"page": p, "storage_path": f"{prefix}/{p}"} for p in pages]
    _sql(
        "INSERT INTO ai.sources (id, name, file_type, storage_path, extraction_status, derivatives,"
        " auto_metadata) VALUES (:id, :name, 'application/pdf', :path, 'extracted',"
        " CAST(:der AS jsonb), CAST(:auto AS jsonb))",
        id=source,
        name=name,
        path=f"{prefix}/original.pdf",
        der=json.dumps({"page_text": records}),
        auto=json.dumps({"extraction_method": "pdfplumber"}),
    )
    _sql(
        "INSERT INTO ai.indexed_sources (id, knowledge_base_id, source_id, index_status)"
        " VALUES (:id, :kb, :source, 'indexed')",
        id=indexed,
        kb=kb,
        source=source,
    )
    content = "\n\n".join(pages.values())
    _sql(
        "INSERT INTO ai.chunks (id, indexed_source_id, knowledge_base_id, source_id, text,"
        " chunk_index, tokens, meta) VALUES (:id, :indexed, :kb, :source, :text, 0, 40,"
        " CAST(:meta AS jsonb))",
        id=chunk,
        indexed=indexed,
        kb=kb,
        source=source,
        text=content,
        meta=json.dumps({"pages": list(pages), "source_name": name}),
    )
    _sql(
        "INSERT INTO ai.embeddings (item_id, item_table, indexed_source_id, knowledge_base_id,"
        " source_id, embedding_model, dims, embedding) VALUES (:chunk, 'chunks', :indexed, :kb,"
        " :source, 'text-embedding-3-small', 1536, CAST(:vector AS vector))",
        chunk=chunk,
        indexed=indexed,
        kb=kb,
        source=source,
        vector=str(stand_in_model.embed(content)),
    )
    return source


@pytest.fixture
def kb(app, client):
    kb_id = str(uuid.uuid4())
    _sql(
        "INSERT INTO ai.knowledge_bases (id, name, indexing_config, retrieval_config) VALUES"
        " (:id, 'Shop', CAST(:indexing AS jsonb), CAST(:retrieval AS jsonb))",
        id=kb_id,
        indexing=json.dumps(
            {"strategy": "chunk_embed", "embedding_model": "text-embedding-3-small"}
        ),
        retrieval=json.dumps({"method": "vector_search", "top_k": 5}),
    )
    return {
        "id": kb_id,
        "base": _document(kb_id, "base.pdf", BASE),
        "prices": _document(kb_id, "prices.pdf", PRICES),
    }


def _agent(name, **settings):
    agent_id = str(uuid.uuid4())
    _sql(
        "INSERT INTO ai.agents (id, name, model, system_prompt, settings) VALUES"
        " (:id, :name, 'gpt-4o-mini', 'You are helpful.', CAST(:settings AS jsonb))",
        id=agent_id,
        name=name,
        settings=json.dumps(settings),
    )
    return agent_id


def _orchestration(*agents, strategy="supervisor"):
    orch_id = str(uuid.uuid4())
    _sql(
        "INSERT INTO ai.orchestrations (id, name, description, strategy, orchestrator_config,"
        " settings) VALUES (:id, 'Shop desk', '', :strategy, CAST(:config AS jsonb), '{}')",
        id=orch_id,
        strategy=strategy,
        config=json.dumps({"model": "gpt-4o"}),
    )
    for position, agent_id in enumerate(agents):
        _sql(
            "INSERT INTO ai.orchestration_entities (id, orchestration_id, entity_type,"
            " entity_ref_id, role_description, position, config)"
            " VALUES (:id, :orch, 'agent', :agent, 'answers questions', :position, '{}')",
            id=str(uuid.uuid4()),
            orch=orch_id,
            agent=agent_id,
            position=position,
        )
    return orch_id


def _stream(client, path, headers, **body):
    response = client.post(path, json=body, headers=headers)
    raw = response.get_data(as_text=True)
    assert response.status_code == 200, raw
    events = [json.loads(line[6:]) for line in raw.splitlines() if line.startswith("data: ")]
    done = [e for e in events if e.get("event") == "complete"]
    assert done, raw[-2000:]
    return done[-1], events, raw


def _chat_calls():
    return [call for call in stand_in_model.seen() if call["kind"] == "chat"]


class TestAgentRuns:
    def _run(self, client, headers, kb, agent, message, **body):
        return _stream(
            client,
            f"/api/agents/{agent}/run/stream",
            headers,
            message=message,
            citations_enabled=True,
            runtime_knowledge_bases=[{"id": kb["id"], "source_ids": [kb["base"]]}],
            **body,
        )

    def test_an_answer_cites_the_page_it_came_from(self, client, mock_auth, auth_headers, kb):
        agent = _agent("Desk")
        done, _, _ = self._run(
            client, auth_headers, kb, agent, "How long is the warranty of a blender?"
        )
        [cited] = done["citations"]
        assert "24 months" in done["content"]
        assert (cited["page"], cited["pages"], cited["page_exact"]) == (6, [6], True)
        assert cited["source_id"] == kb["base"]

        messages = client.get(
            f"/api/agents/{agent}/sessions/{done['session_id']}/messages", headers=auth_headers
        )
        if messages.status_code == 404:
            messages = client.get(
                f"/api/sessions/{done['session_id']}/messages", headers=auth_headers
            )
        assert '"page": 6' in json.dumps(messages.get_json())

    def test_a_follow_up_can_cite_what_was_found_before(self, client, mock_auth, auth_headers, kb):
        agent = _agent("Desk")
        first, _, _ = self._run(
            client, auth_headers, kb, agent, "How long is the warranty of a blender?"
        )
        # No knowledge base this time: the answer can only come from the history.
        second, _, _ = _stream(
            client,
            f"/api/agents/{agent}/run/stream",
            auth_headers,
            message="Remind me: the warranty of a blender?",
            session_id=first["session_id"],
            citations_enabled=True,
        )
        [cited] = second["citations"]
        assert cited["source_id"] == kb["base"] and cited["page"] == 6

    def test_the_keys_of_a_run_are_used_and_left_nowhere(
        self, client, mock_auth, auth_headers, kb, caplog
    ):
        caplog.set_level(logging.DEBUG)
        agent = _agent("Desk")
        _, _, raw = self._run(
            client,
            auth_headers,
            kb,
            agent,
            "How long is the warranty of a blender?",
            provider_keys={"openai": RUN_KEY},
        )
        used = {call["key"] for call in stand_in_model.seen()}
        assert used == {RUN_KEY}, "the search and the answer both use the key of the run"
        assert {call["kind"] for call in stand_in_model.seen()} == {"chat", "embeddings"}
        assert RUN_KEY not in raw
        assert RUN_KEY not in caplog.text

        stand_in_model.forget()
        self._run(client, auth_headers, kb, agent, "How long is the warranty of a blender?")
        assert {call["key"] for call in stand_in_model.seen()} == {"sk-project-key-000000"}
        _assert_nowhere_in_the_database(RUN_KEY)

    def test_a_provider_error_that_repeats_the_key_is_cleaned(
        self, client, mock_auth, auth_headers, caplog
    ):
        caplog.set_level(logging.DEBUG)
        agent = _agent("Desk")
        response = client.post(
            f"/api/agents/{agent}/run/stream",
            json={"message": "say the key", "provider_keys": {"openai": RUN_KEY}},
            headers=auth_headers,
        )
        raw = response.get_data(as_text=True)
        assert stand_in_model.seen()[0]["key"] == RUN_KEY
        assert "Incorrect API key" in raw, raw
        assert RUN_KEY not in raw and RUN_KEY not in caplog.text
        _assert_nowhere_in_the_database(RUN_KEY)

    def test_an_end_user_cannot_bring_a_key(self, client, mock_user_auth, auth_headers):
        agent = _agent("Desk")
        for keys in ({"openai": RUN_KEY}, {}):
            for suffix in ("run", "run/stream"):
                response = client.post(
                    f"/api/agents/{agent}/{suffix}",
                    json={"message": "hi", "provider_keys": keys},
                    headers=auth_headers,
                )
                assert response.status_code == 403
        assert stand_in_model.seen() == []


def _assert_nowhere_in_the_database(secret):
    tables = _sql(
        "SELECT table_name FROM information_schema.tables"
        " WHERE table_schema = 'ai' AND table_type = 'BASE TABLE'"
    )
    for (table,) in tables:
        found = _sql(
            f'SELECT count(*) FROM ai."{table}" t WHERE position(:secret IN t::text) > 0',
            secret=secret,
        )
        assert found[0][0] == 0, table


class TestOrchestrationRuns:
    QUESTION = "What are the costs and the warranty of a blender?"

    def _run(self, client, headers, kb, orch, policy, sales, **body):
        return _stream(
            client,
            f"/api/orchestrations/{orch}/run/stream",
            headers,
            message=body.pop("message", self.QUESTION),
            citations_enabled=True,
            runtime_knowledge_bases=[
                {"id": kb["id"], "source_ids": [kb["base"]], "agent_ids": [policy]},
                {"id": kb["id"], "source_ids": [kb["prices"]], "agent_ids": [sales]},
            ],
            **body,
        )

    def test_two_agents_one_knowledge_base_one_cited_answer(
        self, client, mock_auth, auth_headers, kb
    ):
        policy, sales = _agent("Policy", temperature=0.1), _agent("Sales", temperature=0.9)
        orch = _orchestration(policy, sales)
        done, events, _ = self._run(client, auth_headers, kb, orch, policy, sales)

        pages = {(c["source_id"], c["page"]) for c in done["citations"]}
        assert pages == {(kb["base"], 6), (kb["prices"], 1)}
        assert len({c["key"] for c in done["citations"]}) == 2
        assert "24 months" in done["content"] and "4500 taka" in done["content"]
        assert "Let me look that up" not in done["content"], "only the final answer"

        # Each member kept its own settings and signed what it caused.
        assert {c["temperature"] for c in _chat_calls() if "knowledge_search" in c["tools"]} == {
            0.1,
            0.9,
        }
        searches = [e for e in events if e.get("tool_name") == "knowledge_search"]
        assert {e["agent_name"] for e in searches} == {"Policy", "Sales"}
        assert {e["agent_id"] for e in searches} == {policy, sales}

        # The same citations when the conversation is opened again.
        url = f"/api/orchestrations/{orch}/sessions/{done['session_id']}"
        stored = client.get(f"{url}/messages", headers=auth_headers).get_json()["messages"][-1]
        assert {c["page"] for c in stored["citations"]} == {1, 6}
        run = client.get(
            f"/api/orchestrations/runs/{done['run_id']}", headers=auth_headers
        ).get_json()
        assert {c["page"] for c in run["citations"]} == {1, 6}
        assert all(e.get("type") != "citations" for e in run["events"])

    def test_a_continued_conversation_can_cite_the_earlier_answer(
        self, client, mock_auth, auth_headers, kb
    ):
        orch = _orchestration(policy := _agent("Policy"), sales := _agent("Sales"))
        first, _, _ = self._run(client, auth_headers, kb, orch, policy, sales)
        # No knowledge base this time: only the conversation has the answer.
        second, _, _ = _stream(
            client,
            f"/api/orchestrations/{orch}/run/stream",
            auth_headers,
            message="Again please: how long is the warranty?",
            session_id=first["session_id"],
            citations_enabled=True,
        )
        assert [(c["source_id"], c["page"]) for c in second["citations"]] == [(kb["base"], 6)]

    def test_the_keys_of_a_run_reach_every_member(
        self, client, mock_auth, auth_headers, kb, caplog
    ):
        caplog.set_level(logging.DEBUG)
        orch = _orchestration(policy := _agent("Policy"), sales := _agent("Sales"))
        _, _, raw = self._run(
            client, auth_headers, kb, orch, policy, sales, provider_keys={"openai": RUN_KEY}
        )
        assert {call["key"] for call in stand_in_model.seen()} == {RUN_KEY}
        assert len(_chat_calls()) >= 6
        assert RUN_KEY not in raw and RUN_KEY not in caplog.text
        _assert_nowhere_in_the_database(RUN_KEY)

    def test_without_citations_the_run_is_as_before(self, client, mock_auth, auth_headers, kb):
        orch = _orchestration(_agent("Policy"))
        done, _, _ = _stream(
            client, f"/api/orchestrations/{orch}/run/stream", auth_headers, message="Hello there"
        )
        assert "citations" not in done

    def test_the_rule_of_an_agent_holds_inside_an_orchestration(
        self, client, mock_auth, auth_headers, kb
    ):
        policy, sales = _agent("Policy"), _agent("Sales")
        _sql(
            "INSERT INTO ai.hooks (id, agent_id, event, matcher, type, config, enabled, position)"
            " VALUES (:id, :agent, 'PreToolUse', 'knowledge_search', 'rule',"
            " CAST(:config AS jsonb), true, 0)",
            id=str(uuid.uuid4()),
            agent=sales,
            config=json.dumps({"condition": "query CONTAINS 'costs'", "action": "deny"}),
        )
        orch = _orchestration(policy, sales)
        done, _, _ = self._run(client, auth_headers, kb, orch, policy, sales)
        assert {c["source_id"] for c in done["citations"]} == {kb["base"]}
        assert "4500" not in done["content"]

    def test_a_member_waits_for_approval_under_its_own_run(
        self, client, app, mock_auth, auth_headers, kb
    ):
        policy, sales = _agent("Policy"), _agent("Sales")
        _sql(
            "INSERT INTO ai.hooks (id, agent_id, event, matcher, type, config, enabled, position)"
            " VALUES (:id, :agent, 'PreToolUse', 'knowledge_search', 'approval',"
            " CAST(:config AS jsonb), true, 0)",
            id=str(uuid.uuid4()),
            agent=sales,
            config=json.dumps({"timeout": 20}),
        )
        orch = _orchestration(policy, sales)
        response = client.post(
            f"/api/orchestrations/{orch}/run/stream",
            json={
                "message": self.QUESTION,
                "citations_enabled": True,
                "runtime_knowledge_bases": [{"id": kb["id"]}],
            },
            headers=auth_headers,
        )
        done = asked = None
        for chunk in response.iter_encoded():
            for line in chunk.decode().splitlines():
                if not line.startswith("data: "):
                    continue
                event = json.loads(line[6:])
                if event["event"] == "approval_requested":
                    asked = event
                    with app.test_client() as other:
                        answer = other.post(
                            f"/api/agents/runs/{event['run_id']}/approve",
                            json={"approved": True},
                            headers=auth_headers,
                        )
                    assert answer.status_code == 200, answer.get_data(as_text=True)
                if event["event"] == "complete":
                    done = event
        assert asked["agent_name"] == "Sales" and asked["agent_id"] == sales
        assert asked["run_id"] != done["run_id"]
        assert "4500 taka" in done["content"]

    def test_the_supervisor_uses_a_tool_itself(self, client, mock_auth, auth_headers):
        orch = _orchestration(_agent("Policy"))
        url = f"/api/orchestrations/{orch}/entities"
        added = client.post(
            url,
            json={"entity_type": "tool", "config": {"tool_name": "http_request"}},
            headers=auth_headers,
        )
        assert added.status_code == 201, added.get_data(as_text=True)
        done, events, _ = _stream(
            client,
            f"/api/orchestrations/{orch}/run/stream",
            auth_headers,
            message='use http_request {"url": "http://127.0.0.1:9/"}',
        )
        [call] = [
            e
            for e in events
            if e.get("event") == "tool_call"
            and "http_re" in str(e)
            and not e["tool_name"].startswith("delegate_to_")
        ]
        assert call["tool_name"] == "http_request" and "agent_id" not in call

    @pytest.mark.parametrize(
        ("config", "message"),
        [
            ({}, "either"),
            ({"tool_name": "database_query"}, "only for an agent"),
            ({"tool_name": "database_write"}, "only for an agent"),
            ({"tool_name": "code_execute"}, "only for an agent"),
            ({"tool_name": "nothing_like_it"}, "unknown"),
            ({"tool_name": ["web_search"]}, "unknown"),
            ({"tool_id": str(uuid.uuid4())}, "not found"),
            ({"tool_id": "x"}, "id of a custom tool"),
            ({"tool_name": "web_search", "tool_id": str(uuid.uuid4())}, "either"),
            ({"tool_name": "web_search", "config_override": {"rules": []}}, "rules"),
        ],
    )
    def test_tools_a_supervisor_cannot_have(self, client, mock_auth, auth_headers, config, message):
        orch = _orchestration(_agent("Policy"))
        refused = client.post(
            f"/api/orchestrations/{orch}/entities",
            json={"entity_type": "tool", "config": config},
            headers=auth_headers,
        )
        assert refused.status_code == 400
        assert message in refused.get_json()["error"]

    @pytest.mark.parametrize("strategy", ["sequential", "parallel"])
    def test_the_other_strategies_cite_too(self, client, mock_auth, auth_headers, kb, strategy):
        orch = _orchestration(
            policy := _agent("Policy"), sales := _agent("Sales"), strategy=strategy
        )
        done, events, _ = self._run(client, auth_headers, kb, orch, policy, sales)
        assert done["status"] == "completed"
        assert done["citations"], done
        keys = [e["key"] for e in events if e.get("event") == "citation_registered"]
        assert sorted(keys) == [1, 2]
        assert {e["agent_name"] for e in events if e.get("event") == "citation_registered"} == {
            "Policy",
            "Sales",
        }


class TestOrchestrationSessions:
    def _session(self, client, headers, kb):
        orch = _orchestration(_agent("Policy"))
        created = client.post(
            f"/api/orchestrations/{orch}/sessions",
            json={"metadata": {"channel": "web"}},
            headers=headers,
        ).get_json()
        done, _, _ = _stream(
            client,
            f"/api/orchestrations/{orch}/run/stream",
            headers,
            message="Hello there",
            session_id=created["session_id"],
        )
        return orch, done["session_id"]

    def test_get_and_delete(self, client, mock_auth, auth_headers, kb):
        orch, session = self._session(client, auth_headers, kb)
        url = f"/api/orchestrations/{orch}/sessions/{session}"
        found = client.get(url, headers=auth_headers)
        assert found.status_code == 200
        assert found.get_json()["run_count"] == 1
        assert found.get_json()["metadata"] == {"channel": "web"}
        assert _sql("SELECT count(*) FROM ai.agent_runs")[0][0] == 1

        assert client.delete(url, headers=auth_headers).get_json() == {"deleted": True}
        for table in ("orchestration_sessions", "orchestration_runs", "agent_runs"):
            assert _sql(f"SELECT count(*) FROM ai.{table}")[0][0] == 0, table
        assert client.get(url, headers=auth_headers).status_code == 404
        assert client.delete(url, headers=auth_headers).status_code == 404

    def test_another_orchestration_or_user_sees_nothing(
        self, client, mocker, mock_auth, auth_headers, kb
    ):
        orch, session = self._session(client, auth_headers, kb)
        other = _orchestration(_agent("Other"))
        url = f"/api/orchestrations/{other}/sessions/{session}"
        assert client.get(url, headers=auth_headers).status_code == 404
        assert client.delete(url, headers=auth_headers).status_code == 404
        mocker.patch(
            "agentic_project_service.auth.decode_jwt",
            return_value={"sub": str(uuid.uuid4()), "role": "authenticated"},
        )
        url = f"/api/orchestrations/{orch}/sessions/{session}"
        assert client.get(url, headers=auth_headers).status_code == 404
        assert client.delete(url, headers=auth_headers).status_code == 404
        assert _sql("SELECT count(*) FROM ai.orchestration_sessions")[0][0] == 1

    def test_a_session_at_work_is_not_deleted(self, client, mock_auth, auth_headers, kb):
        orch, session = self._session(client, auth_headers, kb)
        _sql("UPDATE ai.orchestration_runs SET status = 'running'")
        url = f"/api/orchestrations/{orch}/sessions/{session}"
        assert client.delete(url, headers=auth_headers).status_code == 409
        assert client.get(url, headers=auth_headers).status_code == 200


class TestPrograms:
    """code_execute asks a person first, whichever way the agent got it."""

    @pytest.fixture
    def programs(self, monkeypatch):
        """What reached the code runner."""
        from agentic_project_service.services import code_runner

        seen = []

        def run_program(language, code, files, timeout):
            seen.append(code)
            return {"status": "ok", "stdout": "42\n", "stderr": "", "files": [], "seconds": 0.1}

        monkeypatch.setattr(code_runner, "run_program", run_program)
        monkeypatch.setattr(code_runner, "socket_path", lambda: "/")
        return seen

    def _coder(self, client, headers, config=None, tools=1):
        agent = _agent("Coder")
        for _ in range(tools):
            added = client.post(
                f"/api/agents/{agent}/tools",
                json={
                    "tool_type": "builtin",
                    "tool_name": "code_execute",
                    "config_override": config or {},
                },
                headers=headers,
            )
            assert added.status_code == 201, added.get_data(as_text=True)
        return agent

    def _ask(self, app, client, headers, url, approved):
        """Run it, and answer the question if there is one."""
        questions, done, run_id = [], None, None
        with client.post(
            url,
            json={"message": 'use code_execute {"language": "python", "code": "print(6 * 7)"}'},
            headers=headers,
            buffered=False,
        ) as response:
            for line in response.iter_encoded():
                for part in line.decode().splitlines():
                    if not part.startswith("data: "):
                        continue
                    event = json.loads(part[6:])
                    run_id = event.get("run_id") or run_id
                    if event["event"] == "approval_requested":
                        questions.append(event)
                        with app.test_client() as other:
                            answer = other.post(
                                f"/api/agents/runs/{run_id}/approve",
                                json={"approved": approved},
                                headers=headers,
                            )
                        assert answer.status_code == 200, answer.get_data(as_text=True)
                    if event["event"] == "complete":
                        done = event
        return questions, done

    def test_nothing_runs_until_a_person_says_yes(
        self, app, client, mock_auth, auth_headers, programs
    ):
        agent = self._coder(client, auth_headers)
        url = f"/api/agents/{agent}/run/stream"
        [question], done = self._ask(app, client, auth_headers, url, approved=False)
        assert question["tool_name"] == "code_execute"
        assert question["tool_input"]["code"] == "print(6 * 7)"
        assert programs == [] and done is not None
        [_], _ = self._ask(app, client, auth_headers, url, approved=True)
        assert programs == ["print(6 * 7)"]

    def test_an_agent_of_an_orchestration_asks_too(
        self, app, client, mock_auth, auth_headers, programs
    ):
        orch = _orchestration(self._coder(client, auth_headers))
        url = f"/api/orchestrations/{orch}/run/stream"
        questions, _ = self._ask(app, client, auth_headers, url, approved=False)
        assert questions and programs == []

    def test_only_a_real_no_switches_the_question_off(
        self, app, client, mock_auth, auth_headers, programs
    ):
        from agentic_project_service.services.hook_loader import load_hooks_for_agent

        for value in ("false", 0, None, "no"):
            refused = client.post(
                f"/api/agents/{_agent('X')}/tools",
                json={
                    "tool_type": "builtin",
                    "tool_name": "code_execute",
                    "config_override": {"ask_first": value},
                },
                headers=auth_headers,
            )
            assert refused.status_code == 400
        quiet = self._coder(client, auth_headers, {"ask_first": False})
        questions, _ = self._ask(
            app, client, auth_headers, f"/api/agents/{quiet}/run/stream", approved=True
        )
        assert questions == [] and programs == ["print(6 * 7)"]
        # Given twice, once with the question off: it still asks
        both = self._coder(client, auth_headers, {"ask_first": False})
        _sql(
            "INSERT INTO ai.agent_tools (agent_id, tool_type, tool_name, config_override)"
            " VALUES (:id, 'builtin', 'code_execute', '{\"ask_first\": 0}')",
            id=both,
        )
        with app.app_context():
            assert [h.type for h in load_hooks_for_agent(both)] == ["approval"]

    def test_one_question_when_the_agent_has_its_own_approval_hook(
        self, app, client, mock_auth, auth_headers, programs
    ):
        agent = self._coder(client, auth_headers)
        added = client.post(
            f"/api/agents/{agent}/hooks",
            json={"event": "PreToolUse", "type": "approval", "config": {"message": "Mine"}},
            headers=auth_headers,
        )
        assert added.status_code == 201, added.get_data(as_text=True)
        questions, _ = self._ask(
            app, client, auth_headers, f"/api/agents/{agent}/run/stream", approved=True
        )
        assert [q["message"] for q in questions] == ["Mine"]
