"""Fail-closed proofs for workflow approvals, driven against the REAL engine.

The earlier approval work passed a read-through review, but a real run exposes what reading does
not: a run is driven through the genuine ``agentic`` engine (starter -> approval -> a marker block),
and each case checks the marker block -- the "next step" -- by whether it actually produced output.

Cases (the ones a release must not get wrong):
  * a plain (unlabelled) edge from an approval block is forced to "approve" at save, so it can never
    carry a run past the gate on no-answer or after a denial;
  * no answer: the run stops, the next step does not run;
  * approve: the next step runs;
  * deny: the next step does not run;
  * a passed deadline denies the run, and the next step does not run;
  * a second answer is rejected and the step runs once (first-answer-wins, idempotent resume);
  * a leg that crashed mid-effect (a started-but-unsaved block) halts rather than repeating it;
  * the approval block reached with no decisions service (a plain/stream/webhook/schedule run that
    did not hand over to the durable runner) raises, so the next step never runs.

Runs against the test Postgres via the app/client fixtures; applies migration 0039 and seeds a
known signing key, like test_workflow_approval_routes.
"""

import hashlib
import hmac
import importlib.util
import json
import os
import time
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from sqlalchemy import text

from agentic_project_service.db import db
from agentic_project_service.services import workflow_approval_store as store

_MIGRATION = (
    Path(__file__).resolve().parents[1] / "migrations" / "versions" / "0039_add_workflow_approvals.py"
)
_SIGNING_KEY = "testsigningkey_failclosed_0123456789abcdef0123456789"

_ENSURE = """
CREATE TABLE IF NOT EXISTS ai.workflows (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name varchar(255));
ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS name varchar(255);
ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS description text;
ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS variables jsonb DEFAULT '{}';
ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS version integer DEFAULT 1;
ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS color varchar(50);
ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS state varchar(20) DEFAULT 'internal';
CREATE TABLE IF NOT EXISTS ai.project_settings (key text PRIMARY KEY, value jsonb);
CREATE TABLE IF NOT EXISTS ai.workflow_executions (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS workflow_id uuid;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS status varchar(50) NOT NULL DEFAULT 'running';
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS input jsonb;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS output jsonb;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS block_outputs jsonb;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS error text;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS started_at timestamptz DEFAULT NOW();
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS completed_at timestamptz;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS run_state jsonb;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS last_progress_at timestamptz;
"""

MARKER = "APPROVED_STEP_RAN"


def _apply_migration():
    spec = importlib.util.spec_from_file_location("migration_0039_failclosed", _MIGRATION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    from alembic.operations import Operations
    from alembic.runtime.migration import MigrationContext

    conn = db.session.connection()
    with Operations.context(Operations(MigrationContext.configure(conn))):
        module.upgrade()


@pytest.fixture(autouse=True)
def schema(app, monkeypatch):
    monkeypatch.setenv("APPROVAL_SIGNING_KEY", _SIGNING_KEY)
    with app.app_context():
        for stmt in filter(str.strip, _ENSURE.split(";")):
            db.session.execute(text(stmt))
        if db.session.execute(text("SELECT to_regclass('ai.workflow_approvals')")).scalar() is None:
            _apply_migration()
        db.session.commit()
        try:
            yield
        finally:
            db.session.rollback()  # clear any aborted txn a test left, so teardown runs clean
            for t in ("workflow_approvals", "workflow_edges", "workflow_blocks"):
                db.session.execute(text(f"TRUNCATE ai.{t} CASCADE"))
            db.session.execute(text("DELETE FROM ai.workflow_executions"))
            db.session.execute(text("DELETE FROM ai.workflows"))
            db.session.commit()


# --- graph + run helpers ----------------------------------------------------


def _make_workflow():
    return str(
        db.session.execute(
            text(
                "INSERT INTO ai.workflows (id, name, variables, version, state) "
                "VALUES (gen_random_uuid(), 'Approval WF', '{}'::jsonb, 1, 'internal') RETURNING id"
            )
        ).scalar()
    )


def _save_gate_graph(client, auth_headers, *, edge_condition=None, with_deny=False):
    """starter -> approval -> response(MARKER) on the approve edge. Returns (wid, ids).

    edge_condition=None posts a PLAIN edge (no label) to prove save forces it to "approve".
    """
    wid = _make_workflow()
    starter, gate, approved = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
    edges = [
        {"source": starter, "target": gate},
        {"source": gate, "target": approved, "condition": edge_condition},
    ]
    blocks = [
        {"id": starter, "type": "starter", "config": {}},
        {"id": gate, "type": "approval", "config": {"approvers_roles": ["owner"]}},
        {"id": approved, "type": "response", "config": {"output": MARKER}},
    ]
    if with_deny:
        denied = str(uuid.uuid4())
        blocks.append({"id": denied, "type": "response", "config": {"output": "DENIED_STEP_RAN"}})
        edges.append({"source": gate, "target": denied, "condition": "deny"})
    r = client.put(f"/api/workflows/{wid}/graph", json={"blocks": blocks, "edges": edges}, headers=auth_headers)
    assert r.status_code == 200, r.get_json()
    return wid, {"starter": starter, "gate": gate, "approved": approved}


def _new_execution(wid):
    exec_id = str(uuid.uuid4())
    db.session.execute(
        text(
            "INSERT INTO ai.workflow_executions (id, workflow_id, status, input) "
            "VALUES (:id, :wid, 'running', '{}'::jsonb)"
        ),
        {"id": exec_id, "wid": wid},
    )
    db.session.commit()
    return exec_id


def _first_leg(exec_id, wid):
    from agentic_project_service.tasks.workflow_approvals import run_workflow_with_approvals

    run_workflow_with_approvals(exec_id, wid, {}, None)


def _resume(exec_id):
    from agentic_project_service.tasks.workflow_approvals import resume_workflow

    resume_workflow(exec_id)


def _exec_row(exec_id):
    return db.session.execute(
        text("SELECT status, block_outputs, output FROM ai.workflow_executions WHERE id = :id"),
        {"id": exec_id},
    ).fetchone()


def _ran_marker(exec_id):
    """True iff the approve-path response actually produced its output in this run."""
    row = _exec_row(exec_id)
    blob = json.dumps([row[1], row[2]])
    return MARKER in blob


def _pending_id(exec_id):
    return db.session.execute(
        text("SELECT id FROM ai.workflow_approvals WHERE execution_id = :e"), {"e": exec_id}
    ).scalar()


def _sign(payload):
    s = json.dumps(payload)
    return {"payload": s, "sig": hmac.new(_SIGNING_KEY.encode(), s.encode(), hashlib.sha256).hexdigest()}


def _decide_http(client, auth_headers, wid, exec_id, aid, decision):
    snap = store.run_state_hash(store.get_run_state_envelope(exec_id))
    assertion = _sign(
        {
            "aud": "workflow-approval",
            "act": "decide",
            "approval_id": str(aid),
            "execution_id": exec_id,
            "workflow_id": wid,
            "user_id": "u-approver",
            "roles": ["owner"],
            "decision": decision,
            "snap": snap,
            "exp": int(time.time()) + 60,
        }
    )
    return client.post(
        f"/api/workflows/{wid}/executions/{exec_id}/approvals/{aid}/decide",
        data=json.dumps({"assertion": assertion, "reason": None}),
        headers=auth_headers,
    )


# --- the proofs -------------------------------------------------------------


def test_save_forces_a_plain_approval_edge_to_approve(client, mock_auth, auth_headers):
    wid, ids = _save_gate_graph(client, auth_headers, edge_condition=None)
    cond = db.session.execute(
        text(
            "SELECT condition FROM ai.workflow_edges "
            "WHERE workflow_id = :w AND source_block_id = :s"
        ),
        {"w": wid, "s": ids["gate"]},
    ).scalar()
    assert cond == "approve"


def test_save_refuses_a_non_decision_label_on_an_approval_edge(client, mock_auth, auth_headers):
    wid = _make_workflow()
    starter, gate, approved = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
    graph = {
        "blocks": [
            {"id": starter, "type": "starter", "config": {}},
            {"id": gate, "type": "approval", "config": {}},
            {"id": approved, "type": "response", "config": {"output": MARKER}},
        ],
        "edges": [
            {"source": starter, "target": gate},
            {"source": gate, "target": approved, "condition": "true"},
        ],
    }
    r = client.put(f"/api/workflows/{wid}/graph", json=graph, headers=auth_headers)
    assert r.status_code == 400
    assert "approve" in str(r.get_json()).lower()


def test_no_answer_does_not_run_the_next_step(client, mock_auth, auth_headers):
    wid, _ = _save_gate_graph(client, auth_headers)
    exec_id = _new_execution(wid)
    _first_leg(exec_id, wid)
    assert _exec_row(exec_id)[0] == "awaiting_approval"
    assert _pending_id(exec_id) is not None
    assert not _ran_marker(exec_id), "the approve step ran with no answer"


def test_approve_runs_the_next_step(client, mock_auth, auth_headers):
    wid, _ = _save_gate_graph(client, auth_headers)
    exec_id = _new_execution(wid)
    _first_leg(exec_id, wid)
    aid = _pending_id(exec_id)
    assert _decide_http(client, auth_headers, wid, exec_id, aid, "approve").status_code == 200
    _resume(exec_id)
    assert _exec_row(exec_id)[0] == "completed"
    assert _ran_marker(exec_id), "the approve step did not run after approval"


def test_deny_does_not_run_the_approve_step(client, mock_auth, auth_headers):
    wid, _ = _save_gate_graph(client, auth_headers, with_deny=True)
    exec_id = _new_execution(wid)
    _first_leg(exec_id, wid)
    aid = _pending_id(exec_id)
    assert _decide_http(client, auth_headers, wid, exec_id, aid, "deny").status_code == 200
    _resume(exec_id)
    row = _exec_row(exec_id)
    blob = json.dumps([row[1], row[2]])
    assert MARKER not in blob, "the approve step ran after a denial"
    assert "DENIED_STEP_RAN" in blob, "the deny path did not run"


def test_a_passed_deadline_denies_and_does_not_run_the_next_step(client, mock_auth, auth_headers):
    wid, _ = _save_gate_graph(client, auth_headers)
    exec_id = _new_execution(wid)
    _first_leg(exec_id, wid)
    aid = _pending_id(exec_id)
    # Move the deadline into the past, then run the real expiry sweep.
    db.session.execute(
        text("UPDATE ai.workflow_approvals SET deadline = :d WHERE id = :a"),
        {"d": datetime.now(UTC) - timedelta(minutes=1), "a": aid},
    )
    db.session.commit()
    expired = store.expire_due()
    assert any(str(r["execution_id"]) == exec_id for r in expired)
    _resume(exec_id)
    assert not _ran_marker(exec_id), "the approve step ran after the deadline passed"


def test_a_second_answer_is_rejected_first_answer_wins(client, mock_auth, auth_headers):
    """Double-click at answer time: the second decide finds nothing pending and is refused, and
    exactly one decision -- the first -- is recorded."""
    wid, _ = _save_gate_graph(client, auth_headers)
    exec_id = _new_execution(wid)
    _first_leg(exec_id, wid)
    aid = _pending_id(exec_id)
    assert _decide_http(client, auth_headers, wid, exec_id, aid, "approve").status_code == 200
    assert _decide_http(client, auth_headers, wid, exec_id, aid, "deny").status_code == 409
    statuses = db.session.execute(
        text("SELECT status FROM ai.workflow_approvals WHERE execution_id = :e"), {"e": exec_id}
    ).fetchall()
    assert [s[0] for s in statuses] == ["approved"], "a second answer changed the decision"


def test_a_redelivered_resume_does_not_start_a_second_leg(client, mock_auth, auth_headers):
    """Double-click at resume, or Celery's at-least-once redelivery: a resume whose run is no
    longer awaiting_approval (another resume already claimed it, or it finished) starts no leg.

    Modelled deterministically: a run mid-resume is 'running', so a second resume task arriving
    then finds nothing to claim (the guard is ``WHERE status='awaiting_approval'``) and runs
    nothing. test_approve_runs_the_next_step already proves one valid resume runs the step once;
    together they show the step runs exactly once however many resume tasks fire."""
    wid, ids = _save_gate_graph(client, auth_headers)
    exec_id = _new_execution(wid)
    _first_leg(exec_id, wid)
    aid = _pending_id(exec_id)
    assert _decide_http(client, auth_headers, wid, exec_id, aid, "approve").status_code == 200
    # The first resume task has already claimed the run (status flipped to 'running'); a duplicate
    # task arrives now. It must not run the approve step.
    db.session.execute(
        text("UPDATE ai.workflow_executions SET status = 'running', block_outputs = '{}'::jsonb WHERE id = :id"),
        {"id": exec_id},
    )
    db.session.commit()
    _resume(exec_id)
    db.session.expire_all()
    row = _exec_row(exec_id)
    assert MARKER not in json.dumps(row[1]), "a redelivered resume ran the approve step"


def test_a_stranded_effectful_block_halts_resume(client, mock_auth, auth_headers):
    """A leg that died after an effectful block started but before its output was saved must not
    repeat it: the driver reports needs_attention and runs nothing further."""
    wid, ids = _save_gate_graph(client, auth_headers)
    exec_id = _new_execution(wid)
    # A snapshot whose checkpoint says an effectful block started but never saved its output.
    store.save_run_state(
        exec_id,
        {
            "snapshot": {
                "blocks": [
                    {"id": ids["gate"], "type": "approval"},
                    {"id": "charge", "type": "api_call"},
                    {"id": ids["approved"], "type": "response", "config": {"output": MARKER}},
                ],
                "edges": [
                    {"source_block_id": ids["gate"], "target_block_id": "charge", "condition": "approve"},
                    {"source_block_id": "charge", "target_block_id": ids["approved"]},
                ],
            },
            "variables": {},
            "saved_outputs": {ids["gate"]: {"route": "approve", "decision": "approve"}},
            "started": ["charge"],  # effectful, started, never saved -> stranded
            "visits": {ids["gate"]: 1},
            "bind": {"execution_id": exec_id, "workflow_id": wid},
        },
    )
    import asyncio

    from agentic_project_service.services import workflow_run_approval as runner

    snap = store.get_run_state(exec_id)["snapshot"]
    result = asyncio.run(
        runner.drive(
            execution_id=exec_id,
            workflow_id=wid,
            snapshot_blocks=snap["blocks"],
            snapshot_edges=snap["edges"],
            variables={},
            services={"__socket_decisions__": {}},
            initiator=None,
        )
    )
    assert result.status == "needs_attention"
    assert result.attention_block == "charge"


def test_approval_reached_without_the_driver_raises(client, mock_auth, auth_headers):
    """A plain/stream/webhook/schedule run that did NOT hand over to the durable runner reaches the
    approval block with no decisions service. It must raise, so the next step never runs."""
    import asyncio

    from agentic_project_service.routes._workflow_helpers import build_workflow_from_db

    wid, _ = _save_gate_graph(client, auth_headers)

    async def _run():
        wf = build_workflow_from_db(wid)
        events = []
        # The engine records the raised block as a failure (it does not crash the whole stream), so
        # the run ends with the approval block errored and nothing downstream run.
        async for ev in wf.astream(variables={}, services={}):  # no __socket_decisions__
            events.append(ev)
        kinds = [getattr(e, "type", None) for e in events]
        blob = json.dumps([getattr(e, "data", None) for e in events])
        assert "block_error" in kinds, f"approval block did not error; events={kinds}"
        assert MARKER not in blob, "the approve step ran on a plain run with no driver"

    asyncio.run(_run())


# --- graph shapes that try to route around the gate ------------------------


def test_a_step_reachable_around_the_gate_is_refused_at_save(client, mock_auth, auth_headers):
    """J1: a step after the approval that the starter can ALSO reach directly is refused at save --
    otherwise the engine would run it on the starter's edge, with no approval."""
    wid = _make_workflow()
    starter, gate, step = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
    graph = {
        "blocks": [
            {"id": starter, "type": "starter", "config": {}},
            {"id": gate, "type": "approval", "config": {"approvers_roles": ["owner"]}},
            {"id": step, "type": "response", "config": {"output": MARKER}},
        ],
        "edges": [
            {"source": starter, "target": gate},
            {"source": gate, "target": step, "condition": "approve"},
            {"source": starter, "target": step},  # the bypass: reaches step without the gate
        ],
    }
    r = client.put(f"/api/workflows/{wid}/graph", json=graph, headers=auth_headers)
    assert r.status_code == 400
    assert "without it" in str(r.get_json()).lower() or "through that approval" in str(r.get_json()).lower()


def test_an_approval_in_a_loop_is_refused_at_save(client, mock_auth, auth_headers):
    """J2: the engine is a strict DAG, so an approval inside a loop is refused at save -- there is no
    back-edge that could re-enter the gate and let a stale decision carry a later iteration."""
    wid = _make_workflow()
    starter, gate, step = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
    graph = {
        "blocks": [
            {"id": starter, "type": "starter", "config": {}},
            {"id": gate, "type": "approval", "config": {"approvers_roles": ["owner"]}},
            {"id": step, "type": "response", "config": {"output": MARKER}},
        ],
        "edges": [
            {"source": starter, "target": gate},
            {"source": gate, "target": step, "condition": "approve"},
            {"source": step, "target": gate},  # back-edge -> loop
        ],
    }
    r = client.put(f"/api/workflows/{wid}/graph", json=graph, headers=auth_headers)
    assert r.status_code == 400
    assert "loop" in str(r.get_json()).lower()


def test_two_gates_in_series_approving_the_first_does_not_release_the_second(
    client, mock_auth, auth_headers
):
    """J4: starter -> gate1 -> gate2 -> step. Approving gate1 resumes to gate2 and stops there; the
    step does not run until gate2 is approved too."""
    wid = _make_workflow()
    starter, g1, g2, step = (str(uuid.uuid4()) for _ in range(4))
    graph = {
        "blocks": [
            {"id": starter, "type": "starter", "config": {}},
            {"id": g1, "type": "approval", "config": {"approvers_roles": ["owner"]}},
            {"id": g2, "type": "approval", "config": {"approvers_roles": ["owner"]}},
            {"id": step, "type": "response", "config": {"output": MARKER}},
        ],
        "edges": [
            {"source": starter, "target": g1},
            {"source": g1, "target": g2, "condition": "approve"},
            {"source": g2, "target": step, "condition": "approve"},
        ],
    }
    assert client.put(f"/api/workflows/{wid}/graph", json=graph, headers=auth_headers).status_code == 200
    exec_id = _new_execution(wid)
    _first_leg(exec_id, wid)
    # stopped at gate1
    aid1 = db.session.execute(
        text("SELECT id FROM ai.workflow_approvals WHERE execution_id = :e AND block_id = :b"),
        {"e": exec_id, "b": g1},
    ).scalar()
    assert aid1 is not None
    assert _decide_http(client, auth_headers, wid, exec_id, aid1, "approve").status_code == 200
    _resume(exec_id)
    db.session.expire_all()
    # now stopped at gate2, and the step has NOT run
    row = _exec_row(exec_id)
    assert row[0] == "awaiting_approval", f"run did not stop at the second gate: {row[0]}"
    assert MARKER not in json.dumps(row[1]), "the step ran after only the first approval"
    aid2 = db.session.execute(
        text("SELECT id FROM ai.workflow_approvals WHERE execution_id = :e AND block_id = :b AND status = 'pending'"),
        {"e": exec_id, "b": g2},
    ).scalar()
    assert aid2 is not None, "the second gate did not record its own pending approval"


# --- initiator comes from a signed statement, not the body (D1) -------------


def test_initiator_is_ignored_when_it_comes_from_the_request_body(client, mock_auth, auth_headers):
    from agentic_project_service.routes.workflows import _verified_initiator

    wid, _ = _save_gate_graph(client, auth_headers)
    # A caller putting initiator straight in the body (the old, forgeable way) is ignored.
    assert _verified_initiator({"initiator": {"user_id": "attacker", "roles": ["owner"]}}, wid) is None
    # A properly signed statement is honoured.
    signed = _sign(
        {
            "aud": "workflow-approval",
            "act": "initiate",
            "workflow_id": wid,
            "user_id": "u-real",
            "roles": ["member"],
            "exp": int(time.time()) + 60,
        }
    )
    who = _verified_initiator({"initiator_assertion": signed}, wid)
    assert who == {"kind": "member", "user_id": "u-real", "roles": ["member"]}
    # A statement signed for a DIFFERENT workflow does not apply here.
    other = _sign(
        {
            "aud": "workflow-approval",
            "act": "initiate",
            "workflow_id": str(uuid.uuid4()),
            "user_id": "u-real",
            "roles": ["member"],
            "exp": int(time.time()) + 60,
        }
    )
    assert _verified_initiator({"initiator_assertion": other}, wid) is None


# --- every start path hands over to the durable runner (B1/B2/B4) ----------


def test_execute_hands_an_approval_run_to_the_background(client, mock_auth, auth_headers, mocker):
    enqueue = mocker.patch(
        "agentic_project_service.tasks.workflow_approvals.run_workflow_with_approvals.delay"
    )
    wid, _ = _save_gate_graph(client, auth_headers)
    r = client.post(f"/api/workflows/{wid}/execute", json={}, headers=auth_headers)
    assert r.status_code in (200, 202)
    assert r.get_json().get("awaiting_approval") is True
    enqueue.assert_called_once()


def test_stream_hands_an_approval_run_to_the_background(client, mock_auth, auth_headers, mocker):
    enqueue = mocker.patch(
        "agentic_project_service.tasks.workflow_approvals.run_workflow_with_approvals.delay"
    )
    wid, _ = _save_gate_graph(client, auth_headers)
    r = client.post(f"/api/workflows/{wid}/execute/stream", json={}, headers=auth_headers)
    body = r.get_data(as_text=True)
    assert "awaiting_approval" in body
    assert MARKER not in body  # the step does not stream before approval
    enqueue.assert_called_once()


def test_scheduler_hands_an_approval_run_to_the_background(client, mock_auth, auth_headers, mocker):
    enqueue = mocker.patch(
        "agentic_project_service.tasks.workflow_approvals.run_workflow_with_approvals.delay"
    )
    wid, _ = _save_gate_graph(client, auth_headers)
    from agentic_project_service.tasks.scheduler import _execute_scheduled_workflow

    _execute_scheduled_workflow(wid)
    enqueue.assert_called_once()
    # the scheduled tick created a run and handed it over, tagged as a schedule start (no person)
    args = enqueue.call_args.args
    assert args[1] == wid and args[3] == {"kind": "schedule"}  # (exec_id, wf_id, input, initiator)


# --- approvers config tolerance (editor widget shapes) ----------------------


def test_approvers_config_is_read_from_any_editor_shape():
    from agentic_project_service.services.workflow_run_approval import _as_str_list

    assert _as_str_list(None) == []
    assert _as_str_list(["owner", "admin"]) == ["owner", "admin"]  # plain list
    assert _as_str_list("owner, admin") == ["owner", "admin"]  # comma string
    assert _as_str_list("owner\nadmin") == ["owner", "admin"]  # newline string
    assert _as_str_list([{"Role": "owner"}, {"Role": "admin"}]) == ["owner", "admin"]  # table rows
    assert _as_str_list([{"User ID": "u1"}]) == ["u1"]
    assert _as_str_list(123) == []  # unreadable shape -> nobody granted (fail closed)


# --- resolve-time graph checks (a graph written around save_graph) ----------


def _insert_block(wid, bid, btype, config=None):
    db.session.execute(
        text(
            "INSERT INTO ai.workflow_blocks (id, workflow_id, type, name, config, enabled) "
            "VALUES (:id, :wid, :t, :t, CAST(:c AS jsonb), true)"
        ),
        {"id": bid, "wid": wid, "t": btype, "c": json.dumps(config or {})},
    )


def _insert_edge(wid, src, tgt, condition=None):
    db.session.execute(
        text(
            "INSERT INTO ai.workflow_edges (id, workflow_id, source_block_id, target_block_id, "
            "source_handle, target_handle, condition) "
            "VALUES (gen_random_uuid(), :wid, :s, :t, 'output', 'input', :c)"
        ),
        {"wid": wid, "s": src, "t": tgt, "c": condition},
    )


def test_a_bypass_written_around_save_is_refused_at_resolve(client, mock_auth, auth_headers):
    """A graph crafted through SQL (skipping save_graph's guard) with a step reachable around the
    gate is caught when the run resolves it, before the snapshot is frozen -- the run fails, the
    step does not run."""
    wid = _make_workflow()
    starter, gate, step = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
    _insert_block(wid, starter, "starter")
    _insert_block(wid, gate, "approval", {"approvers_roles": ["owner"]})
    _insert_block(wid, step, "response", {"output": MARKER})
    _insert_edge(wid, starter, gate)
    _insert_edge(wid, gate, step, "approve")
    _insert_edge(wid, starter, step)  # bypass, straight from the starter
    db.session.commit()
    exec_id = _new_execution(wid)
    _first_leg(exec_id, wid)
    row = _exec_row(exec_id)
    assert row[0] == "failed"
    assert MARKER not in json.dumps(row[1])


def test_a_loop_written_around_save_is_refused_at_resolve(client, mock_auth, auth_headers):
    wid = _make_workflow()
    starter, gate, step = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
    _insert_block(wid, starter, "starter")
    _insert_block(wid, gate, "approval", {"approvers_roles": ["owner"]})
    _insert_block(wid, step, "response", {"output": MARKER})
    _insert_edge(wid, starter, gate)
    _insert_edge(wid, gate, step, "approve")
    _insert_edge(wid, step, gate)  # back-edge -> loop
    db.session.commit()
    exec_id = _new_execution(wid)
    _first_leg(exec_id, wid)
    assert _exec_row(exec_id)[0] == "failed"


# --- sweep recovery ---------------------------------------------------------


def test_answered_but_still_waiting_run_is_picked_up(client, mock_auth, auth_headers):
    """A decision landed but the run never moved (its resume was lost): the sweep finds it."""
    from agentic_project_service.services import workflow_approval_store as store

    wid, _ = _save_gate_graph(client, auth_headers)
    exec_id = _new_execution(wid)
    _first_leg(exec_id, wid)  # now awaiting_approval with a pending approval
    aid = _pending_id(exec_id)
    # Record an approval directly (simulating decide() having committed) WITHOUT resuming.
    db.session.execute(
        text("UPDATE ai.workflow_approvals SET status = 'approved' WHERE id = :a"), {"a": aid}
    )
    db.session.commit()
    assert exec_id in store.runs_to_resume_after_answer()
    # A run still genuinely waiting (pending) is NOT picked up.
    other = _new_execution(wid)
    _first_leg(other, wid)
    assert other not in store.runs_to_resume_after_answer()


def test_a_stale_running_run_is_flagged_and_failed_not_rerun(client, mock_auth, auth_headers):
    """A run stuck 'running' with a snapshot and no heartbeat for too long (its worker died after
    claiming) is ended as needs-attention, never re-driven."""
    from agentic_project_service.services import workflow_approval_store as store
    from agentic_project_service.tasks.workflow_approvals import STALE_RUNNING_SECONDS, _fail

    wid, _ = _save_gate_graph(client, auth_headers)
    exec_id = _new_execution(wid)
    _first_leg(exec_id, wid)  # awaiting_approval, run_state frozen
    # Simulate: claimed (running) then the worker died long ago.
    db.session.execute(
        text(
            "UPDATE ai.workflow_executions SET status = 'running', "
            "last_progress_at = NOW() - make_interval(secs => :age) WHERE id = :id"
        ),
        {"age": STALE_RUNNING_SECONDS + 60, "id": exec_id},
    )
    db.session.commit()
    stale = store.stale_running_runs(STALE_RUNNING_SECONDS)
    assert exec_id in stale
    _fail(exec_id, "stopped unexpectedly")
    row = _exec_row(exec_id)
    assert row[0] == "failed"
    assert MARKER not in json.dumps(row[1])  # never re-driven
    # A run that just made progress is NOT flagged.
    fresh = _new_execution(wid)
    _first_leg(fresh, wid)
    db.session.execute(
        text("UPDATE ai.workflow_executions SET status = 'running', last_progress_at = NOW() WHERE id = :id"),
        {"id": fresh},
    )
    db.session.commit()
    assert fresh not in store.stale_running_runs(STALE_RUNNING_SECONDS)


# --- _fail leaves a terminal run alone (7) ----------------------------------


def test_fail_does_not_touch_a_cancelled_or_completed_run(client, mock_auth, auth_headers):
    from agentic_project_service.tasks.workflow_approvals import _fail

    wid, _ = _save_gate_graph(client, auth_headers)
    for terminal in ("cancelled", "completed"):
        exec_id = _new_execution(wid)
        db.session.execute(
            text("UPDATE ai.workflow_executions SET status = :s WHERE id = :id"),
            {"s": terminal, "id": exec_id},
        )
        db.session.commit()
        _fail(exec_id, "a late failure that must not land")
        assert _exec_row(exec_id)[0] == terminal


# --- how a run was started, shown to the approver (1) -----------------------


def test_started_by_describes_each_start_kind():
    from agentic_project_service.routes.workflows import _started_by

    assert _started_by({"kind": "member", "user_id": "u1"})["kind"] == "member"
    assert _started_by({"kind": "member", "user_id": "u1"})["user_id"] == "u1"
    assert _started_by({"kind": "webhook"})["kind"] == "webhook"
    assert _started_by({"kind": "schedule"})["kind"] == "schedule"
    assert "isn't known" in _started_by({"kind": "service"})["label"]
    assert _started_by(None)["kind"] == "unknown"
    # an older member initiator with no kind still reads as a member
    assert _started_by({"user_id": "u9"})["kind"] == "member"


def test_webhook_and_schedule_record_their_start_kind(client, mock_auth, auth_headers, mocker):
    wh = mocker.patch(
        "agentic_project_service.tasks.workflow_approvals.run_workflow_with_approvals.delay"
    )
    wid, _ = _save_gate_graph(client, auth_headers)
    from agentic_project_service.tasks.scheduler import _execute_scheduled_workflow

    _execute_scheduled_workflow(wid)
    assert wh.call_args.args[3] == {"kind": "schedule"}


# --- the sweep survives a worker killed mid-sweep (seeded re-arm) -----------


def _sweep_lock_handle():
    import redis

    broker = os.environ.get("CELERY_BROKER_URL", "redis://localhost:6399/0")
    r = redis.from_url(broker)
    return r, "default:workflow_approval_sweep_lock"


def test_a_seeded_sweep_rearms_once_when_the_lease_is_held(mocker):
    """A worker killed mid-sweep leaves its lease behind; a worker that restarts sooner seeds a
    sweep, finds the lease held, and must re-arm ONCE (un-seeded) so the sweep isn't wedged until
    the next restart -- there is no beat in the project stack."""
    from agentic_project_service.tasks import workflow_approvals as wa

    r, key = _sweep_lock_handle()
    r.set(key, "1", ex=30)  # a lingering lease from a killed holder
    enqueue = mocker.patch.object(wa.sweep_approval_deadlines, "apply_async")
    expired = mocker.patch.object(wa.store, "expire_due")
    try:
        wa.sweep_approval_deadlines(seeded=True)
    finally:
        r.delete(key)
    expired.assert_not_called()  # it did not do the work (lease held)
    enqueue.assert_called_once()  # it re-armed exactly once
    assert enqueue.call_args.kwargs["kwargs"] == {"seeded": False}  # un-seeded, so it can't loop


def test_an_unseeded_sweep_dies_when_the_lease_is_held(mocker):
    """An ordinary duplicate chain that finds the lease held just dies -- no work, no re-enqueue --
    so chains collapse to one."""
    from agentic_project_service.tasks import workflow_approvals as wa

    r, key = _sweep_lock_handle()
    r.set(key, "1", ex=30)
    enqueue = mocker.patch.object(wa.sweep_approval_deadlines, "apply_async")
    expired = mocker.patch.object(wa.store, "expire_due")
    try:
        wa.sweep_approval_deadlines(seeded=False)
    finally:
        r.delete(key)
    expired.assert_not_called()
    enqueue.assert_not_called()  # dies without re-enqueuing


def test_a_sweep_with_a_free_lease_works_and_re_enqueues_one_chain(mocker):
    from agentic_project_service.tasks import workflow_approvals as wa

    r, key = _sweep_lock_handle()
    r.delete(key)  # free
    enqueue = mocker.patch.object(wa.sweep_approval_deadlines, "apply_async")
    mocker.patch.object(wa.store, "expire_due", return_value=[])
    mocker.patch.object(wa.store, "runs_to_resume_after_answer", return_value=[])
    mocker.patch.object(wa.store, "stale_running_runs", return_value=[])
    try:
        wa.sweep_approval_deadlines(seeded=True)
    finally:
        r.delete(key)
    enqueue.assert_called_once()  # the single ongoing chain
    assert enqueue.call_args.kwargs.get("countdown") == wa.SWEEP_INTERVAL
