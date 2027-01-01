"""The HTTP routes that drive a waiting approval run: read state, answer (approve/deny), cancel, and
list what is pending. These are the security-critical surface: the AI service accepts a decision ONLY
with a statement signed by the dashboard's identity route (approval + person + roles + decision +
expiry), so a bare service-role caller cannot forge the approver. The tests mint real signed
statements, and also prove a forged signature, a tampered person, and an expired statement are all
refused, plus first-answer-wins and the resume guard.

Runs against the test Postgres (the ``app``/``client`` fixtures); applies migration 0039 and seeds a
known signing key. The resume enqueue is mocked so no broker is needed.
"""

import hashlib
import hmac
import importlib.util
import json
import time
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from sqlalchemy import text

from agentic_project_service.db import db
from agentic_project_service.routes._workflow_helpers import resolve_blocks
from agentic_project_service.services import workflow_approval_store as store

_MIGRATION = (
    Path(__file__).resolve().parents[1]
    / "migrations"
    / "versions"
    / "0039_add_workflow_approvals.py"
)
_SIGNING_KEY = "testsigningkey_" + "0123456789abcdef0123456789abcdef0123456789abc"[:49]
_ENSURE = """
CREATE TABLE IF NOT EXISTS ai.workflows (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name varchar(255));
CREATE TABLE IF NOT EXISTS ai.workflow_executions (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS workflow_id uuid;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS status varchar(50) NOT NULL DEFAULT 'running';
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS input jsonb;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS output jsonb;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS block_outputs jsonb;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS error text;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS completed_at timestamptz;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS run_state jsonb;
ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS name varchar(255);
"""


def _apply_migration():
    spec = importlib.util.spec_from_file_location("migration_0036", _MIGRATION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    conn = db.session.connection()
    from alembic.operations import Operations
    from alembic.runtime.migration import MigrationContext

    with Operations.context(Operations(MigrationContext.configure(conn))):
        module.upgrade()


@pytest.fixture(autouse=True)
def schema(app, monkeypatch):
    # The signing key is an environment secret shared by the dashboard and the AI service — never a
    # DB row (the SQL editor would read it). Tests sign with the same value the service verifies.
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
            db.session.execute(text("TRUNCATE ai.workflow_approvals"))
            db.session.execute(text("DELETE FROM ai.workflow_executions"))
            db.session.commit()


def _sign(payload: dict, key: str = _SIGNING_KEY) -> dict:
    s = json.dumps(payload)
    return {"payload": s, "sig": hmac.new(key.encode(), s.encode(), hashlib.sha256).hexdigest()}


def _assertion(
    act, approval_id, execution_id, workflow_id, user_id, roles, decision=None, exp_delta=60,
    key=_SIGNING_KEY, snap=None,
):
    p = {
        "aud": "workflow-approval",
        "act": act,
        "approval_id": approval_id,
        "execution_id": execution_id,
        "workflow_id": workflow_id,
        "user_id": user_id,
        "roles": roles,
        "exp": int(time.time()) + exp_delta,
    }
    if decision is not None:
        p["decision"] = decision
    if snap is not None:
        p["snap"] = snap
    return _sign(p, key)


def _seed_waiting(approvers, allow_self_approve=False, initiator=None):
    """A workflow + an execution parked at a pending approval. Returns (wf_id, exec_id, approval_id)."""
    wf_id = str(
        db.session.execute(
            text("INSERT INTO ai.workflows (id, name) VALUES (gen_random_uuid(), 'WF') RETURNING id")
        ).scalar()
    )
    exec_id = str(uuid.uuid4())
    db.session.execute(
        text(
            "INSERT INTO ai.workflow_executions (id, workflow_id, status) "
            "VALUES (:id, :wid, 'running')"
        ),
        {"id": exec_id, "wid": wf_id},
    )
    db.session.commit()
    store.save_run_state(
        exec_id,
        {
            "snapshot": {"blocks": [{"id": "gate"}], "edges": []},
            "variables": {"amount": 42},
            "bind": {"execution_id": exec_id, "workflow_id": wf_id},
        },
    )
    store.record_pending(
        execution_id=exec_id,
        workflow_id=wf_id,
        block_id="gate",
        visit=1,
        approvers=approvers,
        allow_self_approve=allow_self_approve,
        initiator=initiator,
        summary={"will_run": [{"block_id": "charge", "values": {"amount": 42}}]},
        deadline=datetime.now(UTC) + timedelta(hours=24),
    )
    aid = str(
        db.session.execute(
            text("SELECT id FROM ai.workflow_approvals WHERE execution_id = :e"), {"e": exec_id}
        ).scalar()
    )
    return wf_id, exec_id, aid


def _decide(client, auth_headers, wf, ex, aid, assertion, reason=None):
    return client.post(
        f"/api/workflows/{wf}/executions/{ex}/approvals/{aid}/decide",
        data=json.dumps({"assertion": assertion, "reason": reason}),
        headers=auth_headers,
    )


def _status(aid):
    return db.session.execute(
        text("SELECT status FROM ai.workflow_approvals WHERE id = :a"), {"a": aid}
    ).scalar()


def _snap(execution_id):
    """The current frozen snapshot's hash, as the dashboard would read it to bind the decision."""
    return store.run_state_hash(store.get_run_state_envelope(execution_id))


# --- reads ------------------------------------------------------------------


def test_state_shows_the_pending_approval(client, mock_auth, auth_headers):
    wf, ex, aid = _seed_waiting({"roles": ["owner"], "users": []})
    r = client.get(f"/api/workflows/{wf}/executions/{ex}/state", headers=auth_headers)
    assert r.status_code == 200
    body = r.get_json()
    assert body["status"] == "awaiting_approval"
    assert body["pending_approval"]["approval_id"] == aid
    assert body["pending_approval"]["summary"]["will_run"][0]["values"]["amount"] == 42


def test_state_404_for_unknown_execution(client, mock_auth, auth_headers):
    wf = str(uuid.uuid4())
    r = client.get(f"/api/workflows/{wf}/executions/{uuid.uuid4()}/state", headers=auth_headers)
    assert r.status_code == 404


def test_pending_list_includes_the_waiting_run(client, mock_auth, auth_headers):
    _wf, _ex, aid = _seed_waiting({"roles": ["admin"], "users": []})
    r = client.get("/api/workflows/approvals/pending", headers=auth_headers)
    assert r.status_code == 200
    assert aid in [p["approval_id"] for p in r.get_json()["pending"]]


# --- authorization (via a validly signed statement) ------------------------


def test_someone_without_the_role_is_refused(client, mock_auth, auth_headers, mocker):
    enqueue = mocker.patch("agentic_project_service.tasks.workflow_approvals.resume_workflow.delay")
    wf, ex, aid = _seed_waiting({"roles": ["owner"], "users": []})
    r = _decide(client, auth_headers, wf, ex, aid,
                _assertion("decide", aid, ex, wf, "u-x", ["member"], "approve"))
    assert r.status_code == 403
    enqueue.assert_not_called()
    assert _status(aid) == "pending"


def test_the_initiator_cannot_self_approve(client, mock_auth, auth_headers, mocker):
    mocker.patch("agentic_project_service.tasks.workflow_approvals.resume_workflow.delay")
    wf, ex, aid = _seed_waiting({"roles": ["owner"], "users": []}, initiator={"user_id": "u-boss"})
    r = _decide(client, auth_headers, wf, ex, aid,
                _assertion("decide", aid, ex, wf, "u-boss", ["owner"], "approve"))
    assert r.status_code == 403


def test_approve_resumes_and_is_first_answer_wins(client, mock_auth, auth_headers, mocker):
    enqueue = mocker.patch("agentic_project_service.tasks.workflow_approvals.resume_workflow.delay")
    wf, ex, aid = _seed_waiting({"roles": ["owner"], "users": []})
    ok = _decide(client, auth_headers, wf, ex, aid,
                 _assertion("decide", aid, ex, wf, "u-o", ["owner"], "approve", snap=_snap(ex)),
                 reason="fine")
    assert ok.status_code == 200 and ok.get_json()["status"] == "approved"
    enqueue.assert_called_once_with(ex)

    again = _decide(client, auth_headers, wf, ex, aid,
                    _assertion("decide", aid, ex, wf, "u-o2", ["owner"], "deny"))
    assert again.status_code == 409
    assert _status(aid) == "approved"


def test_a_named_user_may_deny(client, mock_auth, auth_headers, mocker):
    enqueue = mocker.patch("agentic_project_service.tasks.workflow_approvals.resume_workflow.delay")
    wf, ex, aid = _seed_waiting({"roles": [], "users": ["u-named"]})
    r = _decide(client, auth_headers, wf, ex, aid,
                _assertion("decide", aid, ex, wf, "u-named", [], "deny", snap=_snap(ex)))
    assert r.status_code == 200 and r.get_json()["status"] == "denied"
    enqueue.assert_called_once_with(ex)


# --- forgery / replay -------------------------------------------------------


def test_a_forged_signature_is_refused(client, mock_auth, auth_headers, mocker):
    enqueue = mocker.patch("agentic_project_service.tasks.workflow_approvals.resume_workflow.delay")
    wf, ex, aid = _seed_waiting({"roles": ["owner"], "users": []})
    # Signed with the wrong key: a caller who lacks the signing key (e.g. a service-role holder).
    forged = _assertion("decide", aid, ex, wf, "u-o", ["owner"], "approve", key="not-the-key")
    r = _decide(client, auth_headers, wf, ex, aid, forged)
    assert r.status_code == 403
    enqueue.assert_not_called()
    assert _status(aid) == "pending"


def test_a_tampered_person_is_refused(client, mock_auth, auth_headers, mocker):
    enqueue = mocker.patch("agentic_project_service.tasks.workflow_approvals.resume_workflow.delay")
    wf, ex, aid = _seed_waiting({"roles": ["owner"], "users": []})
    good = _assertion("decide", aid, ex, wf, "u-member", ["member"], "approve")
    # Rewrite the signed payload to claim Owner, keeping the original signature.
    payload = json.loads(good["payload"])
    payload["roles"] = ["owner"]
    payload["user_id"] = "u-attacker"
    tampered = {"payload": json.dumps(payload), "sig": good["sig"]}
    r = _decide(client, auth_headers, wf, ex, aid, tampered)
    assert r.status_code == 403
    enqueue.assert_not_called()
    assert _status(aid) == "pending"


def test_an_expired_statement_is_refused(client, mock_auth, auth_headers, mocker):
    enqueue = mocker.patch("agentic_project_service.tasks.workflow_approvals.resume_workflow.delay")
    wf, ex, aid = _seed_waiting({"roles": ["owner"], "users": []})
    r = _decide(client, auth_headers, wf, ex, aid,
                _assertion("decide", aid, ex, wf, "u-o", ["owner"], "approve", exp_delta=-10))
    assert r.status_code == 403
    enqueue.assert_not_called()
    assert _status(aid) == "pending"


def test_a_decide_statement_cannot_cancel(client, mock_auth, auth_headers):
    # An assertion minted for a different action must not be accepted on cancel.
    wf, ex, _aid = _seed_waiting({"roles": ["owner"], "users": []})
    bad = _assertion("decide", "", ex, wf, "u-o", ["owner"], "approve")
    r = client.post(
        f"/api/workflows/{wf}/executions/{ex}/cancel",
        data=json.dumps({"assertion": bad}),
        headers=auth_headers,
    )
    assert r.status_code == 403


# --- cancel -----------------------------------------------------------------


def test_cancel_by_an_authorized_member(client, mock_auth, auth_headers):
    wf, ex, _aid = _seed_waiting({"roles": ["owner"], "users": []})
    ok = client.post(
        f"/api/workflows/{wf}/executions/{ex}/cancel",
        data=json.dumps({"assertion": _assertion("cancel", "", ex, wf, "u-o", ["owner"])}),
        headers=auth_headers,
    )
    assert ok.status_code == 200 and ok.get_json()["status"] == "cancelled"
    # a second cancel: no longer awaiting
    again = client.post(
        f"/api/workflows/{wf}/executions/{ex}/cancel",
        data=json.dumps({"assertion": _assertion("cancel", "", ex, wf, "u-o", ["owner"])}),
        headers=auth_headers,
    )
    assert again.status_code == 409


# --- repeated resume (at-least-once Celery) ---------------------------------


def test_repeated_resume_runs_one_leg(client, mock_auth, auth_headers, mocker):
    from agentic_project_service.tasks import workflow_approvals as tasks

    leg = mocker.patch.object(tasks, "_run_leg")
    mocker.patch("agentic_project_service.tasks.workflow_approvals.resume_workflow.delay")
    wf, ex, aid = _seed_waiting({"roles": ["owner"], "users": []})
    # Approve so the run is ready to resume, then fire the resume task twice (duplicate delivery).
    _decide(client, auth_headers, wf, ex, aid,
            _assertion("decide", aid, ex, wf, "u-o", ["owner"], "approve", snap=_snap(ex)))
    tasks.resume_workflow(ex)
    tasks.resume_workflow(ex)
    # Only the first resume claims the awaiting->running transition and runs a leg.
    assert leg.call_count == 1


def test_a_hand_flipped_approval_does_not_resume(client, mock_auth, auth_headers, mocker):
    # A Developer's SQL editor can set status='approved', but cannot mint the signed statement the
    # dashboard stores, so the run must refuse to continue.
    from agentic_project_service.tasks import workflow_approvals as tasks

    leg = mocker.patch.object(tasks, "_run_leg")
    mocker.patch("agentic_project_service.tasks.workflow_approvals.resume_workflow.delay")
    _wf, ex, aid = _seed_waiting({"roles": ["owner"], "users": []})
    db.session.execute(
        text("UPDATE ai.workflow_approvals SET status='approved', decided_statement=NULL WHERE id=:a"),
        {"a": aid},
    )
    db.session.execute(
        text("UPDATE ai.workflow_executions SET status='awaiting_approval' WHERE id=:e"), {"e": ex}
    )
    db.session.commit()
    tasks.resume_workflow(ex)
    leg.assert_not_called()
    assert (
        db.session.execute(
            text("SELECT status FROM ai.workflow_executions WHERE id=:e"), {"e": ex}
        ).scalar()
        == "failed"
    )


def test_a_tampered_run_state_does_not_resume(client, mock_auth, auth_headers, mocker):
    # Genuinely approve, then tamper the signed run_state body the way the SQL editor could. The
    # signature no longer fits, so the run refuses rather than resuming on forged state.
    from agentic_project_service.tasks import workflow_approvals as tasks

    leg = mocker.patch.object(tasks, "_run_leg")
    mocker.patch("agentic_project_service.tasks.workflow_approvals.resume_workflow.delay")
    wf, ex, aid = _seed_waiting({"roles": ["owner"], "users": []})
    _decide(client, auth_headers, wf, ex, aid,
            _assertion("decide", aid, ex, wf, "u-o", ["owner"], "approve", snap=_snap(ex)))
    env = db.session.execute(
        text("SELECT run_state FROM ai.workflow_executions WHERE id=:e"), {"e": ex}
    ).scalar()
    body = json.loads(env["body"])
    body["snapshot"]["blocks"].append({"id": "charge-again"})
    tampered = {"body": json.dumps(body), "sig": env["sig"]}
    db.session.execute(
        text(
            "UPDATE ai.workflow_executions SET run_state=CAST(:s AS jsonb), "
            "status='awaiting_approval' WHERE id=:e"
        ),
        {"s": json.dumps(tampered), "e": ex},
    )
    db.session.commit()
    tasks.resume_workflow(ex)
    leg.assert_not_called()
    assert (
        db.session.execute(
            text("SELECT status FROM ai.workflow_executions WHERE id=:e"), {"e": ex}
        ).scalar()
        == "failed"
    )


def test_another_runs_snapshot_cannot_be_swapped_in(client, mock_auth, auth_headers, mocker):
    # Run A (the one being approved) and run B of the same workflow. Both snapshots are validly
    # signed, but B's names execution B in its bind. Copying B's run_state onto A and resuming A must
    # be refused: the snapshot is bound to its own run.
    from agentic_project_service.tasks import workflow_approvals as tasks

    leg = mocker.patch.object(tasks, "_run_leg")
    mocker.patch("agentic_project_service.tasks.workflow_approvals.resume_workflow.delay")
    wf, exA, aidA = _seed_waiting({"roles": ["owner"], "users": []})
    _decide(client, auth_headers, wf, exA, aidA,
            _assertion("decide", aidA, exA, wf, "u-o", ["owner"], "approve", snap=_snap(exA)))
    # A second run B of the same workflow, with a different (larger) amount in its snapshot.
    exB = str(uuid.uuid4())
    db.session.execute(
        text("INSERT INTO ai.workflow_executions (id, workflow_id, status) VALUES (:id,:w,'running')"),
        {"id": exB, "w": wf},
    )
    db.session.commit()
    store.save_run_state(
        exB,
        {
            "snapshot": {"blocks": [{"id": "gate"}, {"id": "charge", "amount": 1000000}], "edges": []},
            "bind": {"execution_id": exB, "workflow_id": wf},
        },
    )
    envB = db.session.execute(
        text("SELECT run_state FROM ai.workflow_executions WHERE id=:e"), {"e": exB}
    ).scalar()
    # Copy B's signed run_state onto A and try to resume A.
    db.session.execute(
        text(
            "UPDATE ai.workflow_executions SET run_state=CAST(:s AS jsonb), "
            "status='awaiting_approval' WHERE id=:e"
        ),
        {"s": json.dumps(envB), "e": exA},
    )
    db.session.commit()
    tasks.resume_workflow(exA)
    leg.assert_not_called()
    assert (
        db.session.execute(
            text("SELECT status FROM ai.workflow_executions WHERE id=:e"), {"e": exA}
        ).scalar()
        == "failed"
    )


def _run_leg_variables(leg):
    """The `variables` the resume passed to _run_leg (5th positional arg)."""
    assert leg.call_count == 1
    return leg.call_args.args[4]


def test_input_changed_after_approval_is_ignored(client, mock_auth, auth_headers, mocker):
    # The amount lives in ai.workflow_executions.input too, which the SQL editor can change after
    # the approval. The run must use the amount frozen in the signed snapshot, not that column.
    from agentic_project_service.tasks import workflow_approvals as tasks

    leg = mocker.patch.object(tasks, "_run_leg")
    mocker.patch("agentic_project_service.tasks.workflow_approvals.resume_workflow.delay")
    wf, ex, aid = _seed_waiting({"roles": ["owner"], "users": []})
    _decide(client, auth_headers, wf, ex, aid,
            _assertion("decide", aid, ex, wf, "u-o", ["owner"], "approve", snap=_snap(ex)))
    # Tamper the DB input column AFTER the approval, then resume.
    db.session.execute(
        text("UPDATE ai.workflow_executions SET input=CAST(:v AS jsonb) WHERE id=:e"),
        {"v": json.dumps({"amount": 999999}), "e": ex},
    )
    db.session.commit()
    tasks.resume_workflow(ex)
    assert _run_leg_variables(leg) == {"amount": 42}


def test_input_changed_before_approval_is_ignored(client, mock_auth, auth_headers, mocker):
    # Changing the input column BEFORE the approval is answered likewise does not reach the run: the
    # snapshot froze the amount at the start, and the run resumes on that.
    from agentic_project_service.tasks import workflow_approvals as tasks

    leg = mocker.patch.object(tasks, "_run_leg")
    mocker.patch("agentic_project_service.tasks.workflow_approvals.resume_workflow.delay")
    wf, ex, aid = _seed_waiting({"roles": ["owner"], "users": []})
    db.session.execute(
        text("UPDATE ai.workflow_executions SET input=CAST(:v AS jsonb) WHERE id=:e"),
        {"v": json.dumps({"amount": 999999}), "e": ex},
    )
    db.session.commit()
    _decide(client, auth_headers, wf, ex, aid,
            _assertion("decide", aid, ex, wf, "u-o", ["owner"], "approve", snap=_snap(ex)))
    tasks.resume_workflow(ex)
    assert _run_leg_variables(leg) == {"amount": 42}


def test_decide_refuses_a_stale_view(client, mock_auth, auth_headers, mocker):
    # The approver answered against a snapshot hash that is no longer current: refuse with
    # "reopen and check again" rather than record an answer to values they did not see.
    mocker.patch("agentic_project_service.tasks.workflow_approvals.resume_workflow.delay")
    wf, ex, aid = _seed_waiting({"roles": ["owner"], "users": []})
    r = _decide(client, auth_headers, wf, ex, aid,
                _assertion("decide", aid, ex, wf, "u-o", ["owner"], "approve", snap="stale-hash"))
    assert r.status_code == 409 and "changed since you opened" in r.get_json()["error"]
    assert _status(aid) == "pending"


def test_a_stale_snapshot_of_the_same_run_cannot_be_replayed(client, mock_auth, auth_headers, mocker):
    # The approval binds the snapshot the approver saw (S1). Replace the run's snapshot with another
    # validly-signed one of the SAME run (S2) and resume: the decision's snapshot hash no longer
    # matches, so it refuses — an older snapshot of the same run can't be replayed under an approval
    # that was given for a different one.
    from agentic_project_service.tasks import workflow_approvals as tasks

    leg = mocker.patch.object(tasks, "_run_leg")
    mocker.patch("agentic_project_service.tasks.workflow_approvals.resume_workflow.delay")
    wf, ex, aid = _seed_waiting({"roles": ["owner"], "users": []})
    _decide(client, auth_headers, wf, ex, aid,
            _assertion("decide", aid, ex, wf, "u-o", ["owner"], "approve", snap=_snap(ex)))
    # A different, validly-signed snapshot of the same run (same bind, different content).
    store.save_run_state(
        ex,
        {
            "snapshot": {"blocks": [{"id": "gate"}, {"id": "extra"}], "edges": []},
            "bind": {"execution_id": ex, "workflow_id": wf},
        },
    )
    db.session.execute(
        text("UPDATE ai.workflow_executions SET status='awaiting_approval' WHERE id=:e"), {"e": ex}
    )
    db.session.commit()
    tasks.resume_workflow(ex)
    leg.assert_not_called()
    assert (
        db.session.execute(
            text("SELECT status FROM ai.workflow_executions WHERE id=:e"), {"e": ex}
        ).scalar()
        == "failed"
    )


# --- round 5: one resolver for both paths; the resolved definition is frozen ---
#
# The normal path resolves each agent block (model, system prompt, KB ids) via
# build_workflow_from_db; the approval path used to snapshot the RAW blocks, so a
# paused run resolved its agent live at resume and could be changed by SQL in
# between. Both paths now use resolve_blocks, so the signed snapshot carries the
# definition that was in force at approval time.


def _new_workflow() -> str:
    return str(
        db.session.execute(
            text("INSERT INTO ai.workflows (id, name) VALUES (gen_random_uuid(), 'WF') RETURNING id")
        ).scalar()
    )


def _seed_agent_block(wf_id: str, system_prompt: str, model: str = "gpt-4o", with_agent: bool = True):
    """An agent block on ``wf_id`` pointing at an agent row (created unless with_agent=False)."""
    agent_id = str(uuid.uuid4())
    if with_agent:
        db.session.execute(
            text(
                "INSERT INTO ai.agents (id, name, model, system_prompt) "
                "VALUES (:id, 'A', :model, :sp)"
            ),
            {"id": agent_id, "model": model, "sp": system_prompt},
        )
    block_id = str(uuid.uuid4())
    db.session.execute(
        text(
            "INSERT INTO ai.workflow_blocks (id, workflow_id, type, name, config) "
            "VALUES (:id, :wid, 'agent', 'A', CAST(:cfg AS jsonb))"
        ),
        {"id": block_id, "wid": wf_id, "cfg": json.dumps({"agent_id": agent_id})},
    )
    db.session.commit()
    return agent_id, block_id


def _seed_waiting_on(wf_id: str, approvers, blocks, initiator=None):
    """A run parked at a pending approval whose signed snapshot is ``blocks``."""
    exec_id = str(uuid.uuid4())
    db.session.execute(
        text(
            "INSERT INTO ai.workflow_executions (id, workflow_id, status) "
            "VALUES (:id, :wid, 'running')"
        ),
        {"id": exec_id, "wid": wf_id},
    )
    db.session.commit()
    store.save_run_state(
        exec_id,
        {
            "snapshot": {"blocks": blocks, "edges": []},
            "variables": {"amount": 42},
            "bind": {"execution_id": exec_id, "workflow_id": wf_id},
        },
    )
    store.record_pending(
        execution_id=exec_id,
        workflow_id=wf_id,
        block_id="gate",
        visit=1,
        approvers=approvers,
        allow_self_approve=False,
        initiator=initiator,
        summary={"will_run": []},
        deadline=datetime.now(UTC) + timedelta(hours=24),
    )
    aid = str(
        db.session.execute(
            text("SELECT id FROM ai.workflow_approvals WHERE execution_id = :e"), {"e": exec_id}
        ).scalar()
    )
    return exec_id, aid


def test_the_resolver_freezes_the_agent_definition(client, mock_auth, auth_headers):
    wf = _new_workflow()
    agent_id, block_id = _seed_agent_block(wf, "ORIGINAL instructions", model="gpt-4o")

    resolved = resolve_blocks(wf)
    blk = next(b for b in resolved if b["id"] == block_id)
    assert blk["config"]["system_prompt"] == "ORIGINAL instructions"
    assert blk["config"]["model"] == "gpt-4o"
    assert blk["config"]["knowledge_bases"] == []

    # Changing the agent row does NOT touch the already-resolved (frozen) copy...
    db.session.execute(
        text("UPDATE ai.agents SET system_prompt = 'CHANGED' WHERE id = :i"), {"i": agent_id}
    )
    db.session.commit()
    assert blk["config"]["system_prompt"] == "ORIGINAL instructions"
    # ...but a fresh resolve reflects the live row, proving the freeze is a point-in-time copy.
    fresh = next(b for b in resolve_blocks(wf) if b["id"] == block_id)
    assert fresh["config"]["system_prompt"] == "CHANGED"


def test_resume_runs_the_frozen_prompt_not_the_live_agent(client, mock_auth, auth_headers, mocker):
    from agentic_project_service.tasks import workflow_approvals as tasks

    leg = mocker.patch.object(tasks, "_run_leg")
    mocker.patch("agentic_project_service.tasks.workflow_approvals.resume_workflow.delay")

    wf = _new_workflow()
    agent_id, block_id = _seed_agent_block(wf, "FROZEN instructions")
    resolved = resolve_blocks(wf)  # what the first leg would freeze into the snapshot
    ex, aid = _seed_waiting_on(wf, {"roles": ["owner"], "users": []}, [{"id": "gate"}] + resolved)
    _decide(
        client, auth_headers, wf, ex, aid,
        _assertion("decide", aid, ex, wf, "u-o", ["owner"], "approve", snap=_snap(ex)),
    )

    # The SQL editor rewrites the agent's instructions AFTER approval.
    db.session.execute(
        text("UPDATE ai.agents SET system_prompt = 'CHANGED' WHERE id = :i"), {"i": agent_id}
    )
    db.session.commit()

    tasks.resume_workflow(ex)

    leg.assert_called_once()
    passed_blocks = leg.call_args.args[2]  # _run_leg(exec_id, wf_id, blocks, edges, vars, initiator)
    blk = next(b for b in passed_blocks if b.get("id") == block_id)
    assert blk["config"]["system_prompt"] == "FROZEN instructions"


def test_a_deleted_agent_stops_the_first_leg(client, mock_auth, auth_headers, mocker):
    from agentic_project_service.tasks import workflow_approvals as tasks

    leg = mocker.patch.object(tasks, "_run_leg")
    wf = _new_workflow()
    _seed_agent_block(wf, "x", with_agent=False)  # block points at an agent that does not exist
    ex = str(uuid.uuid4())
    db.session.execute(
        text(
            "INSERT INTO ai.workflow_executions (id, workflow_id, status) "
            "VALUES (:id, :wid, 'running')"
        ),
        {"id": ex, "wid": wf},
    )
    db.session.commit()

    tasks.run_workflow_with_approvals(ex, wf, {}, None)

    leg.assert_not_called()  # resolution raised before any leg ran
    row = db.session.execute(
        text("SELECT status, error FROM ai.workflow_executions WHERE id = :i"), {"i": ex}
    ).fetchone()
    assert row[0] == "failed"
    assert "no longer exists" in (row[1] or "")

