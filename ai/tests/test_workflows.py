"""Tests for workflow CRUD routes."""

import json
import uuid

import pytest
from sqlalchemy import text


@pytest.fixture(autouse=True)
def _truncate_workflows(app):
    """Clean ai.workflows between tests (conftest's autouse omits it)."""
    from agentic_project_service.db import db
    yield
    with app.app_context():
        # workflow_executions is in conftest's autouse cleanup; workflows isn't.
        # CASCADE handles workflow_blocks/workflow_edges/copilot_sessions.
        db.session.execute(text('TRUNCATE "ai".workflows CASCADE'))
        db.session.commit()


@pytest.fixture(scope="module", autouse=True)
def _ensure_workflows_schema(app):
    """Add columns + executions table the ORM stub omits.

    The Workflow / WorkflowExecution ORM classes in models/tenant.py are FK-resolution
    stubs only (id column). Routes use raw SQL against the full ai_schema.sql
    schema. Apply the columns + ai.workflow_executions table this module needs.
    """
    from agentic_project_service.db import db

    with app.app_context():
        db.session.execute(
            text(
                """
                ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS name VARCHAR(255);
                ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS description TEXT;
                ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS variables JSONB DEFAULT '{}';
                ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS version INTEGER DEFAULT 1;
                ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS color VARCHAR(50);
                ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS state VARCHAR(20) DEFAULT 'internal';
                ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS schedule_config JSONB DEFAULT NULL;
                ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
                ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
                """
            )
        )
        db.session.execute(
            text(
                """
                ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS workflow_id UUID;
                ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'pending';
                ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
                """
            )
        )
        db.session.commit()
    yield


class TestListWorkflowsExtended:
    def _seed_workflows(self, app, count: int, name_prefix: str = "WF"):
        from agentic_project_service.db import db
        with app.app_context():
            for i in range(count):
                db.session.execute(
                    text(
                        "INSERT INTO ai.workflows (id, name, description, variables, version, state) "
                        "VALUES (gen_random_uuid(), :name, NULL, '{}'::jsonb, 1, 'internal')"
                    ),
                    {"name": f"{name_prefix} {i:03d}"},
                )
            db.session.commit()

    def test_envelope_unchanged(self, client, mock_auth, auth_headers, app):
        """Public envelope { workflows, total, limit, offset } preserved."""
        self._seed_workflows(app, 3)
        resp = client.get("/api/workflows", headers=auth_headers)
        data = resp.get_json()
        assert set(data.keys()) >= {"workflows", "total", "limit", "offset"}
        assert isinstance(data["workflows"], list)

    def test_search_by_name(self, client, mock_auth, auth_headers, app):
        self._seed_workflows(app, 5, name_prefix="Foo")
        self._seed_workflows(app, 5, name_prefix="Bar")
        resp = client.get("/api/workflows?q=Foo", headers=auth_headers)
        data = resp.get_json()
        assert data["total"] == 5
        assert all("Foo" in w["name"] for w in data["workflows"])

    def test_sort_by_name(self, client, mock_auth, auth_headers, app):
        self._seed_workflows(app, 5)
        resp = client.get("/api/workflows?sort=name&order=asc", headers=auth_headers)
        names = [w["name"] for w in resp.get_json()["workflows"]]
        assert names == sorted(names)

    def test_sort_invalid_returns_400(self, client, mock_auth, auth_headers):
        resp = client.get("/api/workflows?sort=bogus", headers=auth_headers)
        assert resp.status_code == 400

    def test_response_includes_execution_count(self, client, mock_auth, auth_headers, app):
        from agentic_project_service.db import db
        with app.app_context():
            wf_id = db.session.execute(
                text(
                    "INSERT INTO ai.workflows (id, name, variables, version, state) "
                    "VALUES (gen_random_uuid(), 'WF with runs', '{}'::jsonb, 1, 'internal') "
                    "RETURNING id"
                )
            ).scalar()
            for _ in range(3):
                db.session.execute(
                    text(
                        "INSERT INTO ai.workflow_executions (id, workflow_id, status) "
                        "VALUES (gen_random_uuid(), :wf_id, 'completed')"
                    ),
                    {"wf_id": wf_id},
                )
            db.session.commit()
        resp = client.get("/api/workflows?q=WF with runs", headers=auth_headers)
        w = resp.get_json()["workflows"][0]
        assert w["execution_count"] == 3
        assert w["last_execution_at"] is not None

    def test_unused_workflow_has_zero_aggregates(self, client, mock_auth, auth_headers, app):
        self._seed_workflows(app, 1, name_prefix="Unused")
        resp = client.get("/api/workflows?q=Unused", headers=auth_headers)
        w = resp.get_json()["workflows"][0]
        assert w["execution_count"] == 0
        assert w["last_execution_at"] is None

    def test_sort_by_last_execution_at_nulls_last(self, client, mock_auth, auth_headers, app):
        from agentic_project_service.db import db
        with app.app_context():
            ids = []
            for name in ("A_wfsort", "B_wfsort", "C_wfsort"):
                wid = db.session.execute(
                    text(
                        "INSERT INTO ai.workflows (id, name, variables, version, state) "
                        "VALUES (gen_random_uuid(), :name, '{}'::jsonb, 1, 'internal') "
                        "RETURNING id"
                    ),
                    {"name": name},
                ).scalar()
                ids.append(wid)
            # Give B_wfsort an execution
            db.session.execute(
                text(
                    "INSERT INTO ai.workflow_executions (id, workflow_id, status) "
                    "VALUES (gen_random_uuid(), :wid, 'completed')"
                ),
                {"wid": ids[1]},
            )
            db.session.commit()
        resp = client.get("/api/workflows?sort=last_execution_at&order=desc&q=_wfsort", headers=auth_headers)
        names = [w["name"] for w in resp.get_json()["workflows"]]
        assert names[0] == "B_wfsort"
        assert set(names[1:]) == {"A_wfsort", "C_wfsort"}


class TestCodeBlockSave:
    """The save route marks a block legacy only from the STORED mark, so a NEW code block saved
    twice stays in the runner."""

    def _make_workflow(self, app):
        from agentic_project_service.db import db

        with app.app_context():
            wid = db.session.execute(
                text(
                    "INSERT INTO ai.workflows (id, name, variables, version, state) "
                    "VALUES (gen_random_uuid(), 'Code WF', '{}'::jsonb, 1, 'internal') RETURNING id"
                )
            ).scalar()
            db.session.commit()
            return str(wid)

    def _stored_config(self, app, wid, block_id):
        from agentic_project_service.db import db

        with app.app_context():
            return db.session.execute(
                text("SELECT config FROM ai.workflow_blocks WHERE workflow_id = :w AND id = :b"),
                {"w": wid, "b": block_id},
            ).scalar()

    def test_a_new_code_block_saved_twice_stays_in_the_runner(
        self, client, mock_auth, auth_headers, app, monkeypatch
    ):
        from agentic_project_service.services import workflow_code

        monkeypatch.setattr(workflow_code, "runner_on", lambda: True)
        wid = self._make_workflow(app)
        import uuid

        block_id = str(uuid.uuid4())
        graph = {
            "blocks": [{"id": block_id, "type": "code", "config": {"code": "output = 1"}}],
            "edges": [],
        }

        first = client.put(f"/api/workflows/{wid}/graph", json=graph, headers=auth_headers)
        assert first.status_code == 200, first.get_json()
        assert "socket_legacy" not in (self._stored_config(app, wid, block_id) or {})

        # Save the same graph again: the block is unchanged and was never legacy, so it must NOT
        # pick up the mark and leave the runner.
        second = client.put(f"/api/workflows/{wid}/graph", json=graph, headers=auth_headers)
        assert second.status_code == 200, second.get_json()
        assert "socket_legacy" not in (self._stored_config(app, wid, block_id) or {})

    def _seed_marked_block(self, app, wid, block_id, code):
        from agentic_project_service.db import db

        with app.app_context():
            db.session.execute(
                text(
                    "INSERT INTO ai.workflow_blocks (id, workflow_id, type, name, config, enabled) "
                    "VALUES (:b, :w, 'code', 'calc', CAST(:c AS jsonb), true)"
                ),
                {"b": block_id, "w": wid, "c": json.dumps({"code": code, "socket_legacy": True})},
            )
            db.session.commit()

    def test_a_premove_marked_block_keeps_its_mark_on_an_untouched_save(
        self, client, mock_auth, auth_headers, app, monkeypatch
    ):
        # A pre-move block that uses the network, already marked. Saving the graph untouched must
        # keep the mark — the stored config is matched by its uuid id, not treated as a new block.
        from agentic_project_service.services import workflow_code

        wid = self._make_workflow(app)
        block_id = str(uuid.uuid4())
        self._seed_marked_block(app, wid, block_id, "import requests\noutput = requests.get")
        graph = {
            "blocks": [
                {
                    "id": block_id,
                    "type": "code",
                    "config": {"code": "import requests\noutput = requests.get"},
                }
            ],
            "edges": [],
        }
        # Even with the runner off, the untouched pre-move block saves and keeps its mark.
        monkeypatch.setattr(workflow_code, "runner_on", lambda: False)
        resp = client.put(f"/api/workflows/{wid}/graph", json=graph, headers=auth_headers)
        assert resp.status_code == 200, resp.get_json()
        assert (self._stored_config(app, wid, block_id) or {}).get("socket_legacy") is True

    def test_a_request_id_in_upper_case_matches_the_stored_block(
        self, client, mock_auth, auth_headers, app, monkeypatch
    ):
        # A uuid is case-insensitive; an upper-case id in the request must match the stored block.
        wid = self._make_workflow(app)
        block_id = str(uuid.uuid4())
        self._seed_marked_block(app, wid, block_id, "import httpx\noutput = httpx")
        graph = {
            "blocks": [
                {
                    "id": block_id.upper(),
                    "type": "code",
                    "config": {"code": "import httpx\noutput = httpx"},
                }
            ],
            "edges": [],
        }
        resp = client.put(f"/api/workflows/{wid}/graph", json=graph, headers=auth_headers)
        assert resp.status_code == 200, resp.get_json()
        assert (self._stored_config(app, wid, block_id) or {}).get("socket_legacy") is True
class TestApprovalOrchestrationGuard:
    """A workflow with an approval block can't also hold a team-of-agents (orchestration) block yet
    (a team resolves its members live at run, so a paused run could resume into a changed team).
    Refused at save and at start with a plain message."""

    def _create(self, client, auth_headers) -> str:
        r = client.post("/api/workflows", json={"name": "WF guard"}, headers=auth_headers)
        assert r.status_code == 201, r.get_data(as_text=True)
        return r.get_json()["id"]

    @staticmethod
    def _block(btype: str):
        import uuid
        return {"id": str(uuid.uuid4()), "type": btype, "config": {}, "position": {"x": 0, "y": 0}}

    def test_save_graph_refuses_approval_with_orchestration(self, client, mock_auth, auth_headers, app):
        wf = self._create(client, auth_headers)
        blocks = [self._block("starter"), self._block("approval"), self._block("orchestration")]
        r = client.put(
            f"/api/workflows/{wf}/graph", json={"blocks": blocks, "edges": []}, headers=auth_headers
        )
        assert r.status_code == 400, r.get_data(as_text=True)
        assert "team-of-agents" in (r.get_json().get("error") or "")

    def test_save_graph_allows_approval_without_orchestration(self, client, mock_auth, auth_headers, app):
        wf = self._create(client, auth_headers)
        blocks = [self._block("starter"), self._block("approval")]
        r = client.put(
            f"/api/workflows/{wf}/graph", json={"blocks": blocks, "edges": []}, headers=auth_headers
        )
        # Not refused for this reason — an approval block alone is fine.
        assert r.status_code == 200, r.get_data(as_text=True)
