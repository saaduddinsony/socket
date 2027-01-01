"""The durable side of workflow approvals: the store's DB helpers and the run driver, end to end.

Runs against the test Postgres (the ``app`` fixture). Migration 0039 creates ``ai.workflow_approvals``
and the ``run_state`` column; the pytest ``app`` fixture builds ORM tables only, so the test applies
0039 itself through an Alembic operations context, the same way the 0035 test does, and cleans up
after. Skipped where the test DB is not configured.

What it proves:
- save/get_run_state round-trips the JSON checkpoint.
- record_pending inserts the approval and flips the execution to ``awaiting_approval``.
- decide is first-answer-wins: a second decision on the same approval changes nothing.
- expire_due sweeps a past-deadline pending to ``expired``; cancel_run cancels a waiting run.
- drive() stops at an undecided approval (records a pending with a readable summary), and on a
  later call with the decision in, resumes to the same result an uninterrupted run would reach,
  running the post-approval block exactly once and never re-running what already ran.
"""

import asyncio
import importlib.util
import json
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import ClassVar

import pytest
from agentic.workflow.block import BaseBlock, BlockInput, BlockOutput, BlockRegistry
from alembic.operations import Operations
from alembic.runtime.migration import MigrationContext
from sqlalchemy import text

from agentic_project_service.db import db
from agentic_project_service.services import workflow_approval as wa
from agentic_project_service.services import workflow_approval_store as store
from agentic_project_service.services import workflow_run_approval as run

_MIGRATION = (
    Path(__file__).resolve().parents[1]
    / "migrations"
    / "versions"
    / "0039_add_workflow_approvals.py"
)

# workflow_executions is created by the fixture's ORM create_all on a bare DB, and by migrations on
# the deployment base schema; ensure the shape 0039 needs either way before applying 0039.
# The fixture's ORM create_all may build workflow_executions without the columns 0039 touches
# (status is migration-added in the real schema); add them if missing so 0039 applies either way.
_ENSURE = """
CREATE TABLE IF NOT EXISTS ai.workflows (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE IF NOT EXISTS ai.workflow_executions (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS workflow_id uuid;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS status varchar(50) NOT NULL DEFAULT 'running';
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS input jsonb;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS output jsonb;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS block_outputs jsonb;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS started_at timestamptz DEFAULT now();
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS completed_at timestamptz;
"""


def _migration():
    spec = importlib.util.spec_from_file_location("migration_0036", _MIGRATION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _ops(fn_name):
    conn = db.session.connection()
    ctx = MigrationContext.configure(conn)
    with Operations.context(Operations(ctx)):
        getattr(_migration(), fn_name)()


class _Const(BaseBlock):
    block_type = "const"
    runs: ClassVar[dict] = {}

    async def execute(self, block_input: BlockInput) -> BlockOutput:
        key = self.config.get("__socket_block_id__", "?")
        _Const.runs[key] = _Const.runs.get(key, 0) + 1
        return BlockOutput(data={"value": self.config.get("value")})


@pytest.fixture(autouse=True)
def schema(app):
    with app.app_context():
        for stmt in filter(str.strip, _ENSURE.split(";")):
            db.session.execute(text(stmt))
        have = db.session.execute(text("SELECT to_regclass('ai.workflow_approvals')")).scalar()
        upgraded = have is None
        if upgraded:
            _ops("upgrade")
        db.session.commit()
    wa.install()
    BlockRegistry.register("const", _Const)
    _Const.runs = {}
    yield
    # Leave the 0039 schema in place (a later run sees the table and skips the upgrade); just clear
    # the rows. The migration's own up/down is proved in test_workflow_approval_migration.py.
    with app.app_context():
        db.session.execute(text("TRUNCATE ai.workflow_approvals"))
        db.session.execute(text("DELETE FROM ai.workflow_executions"))
        db.session.commit()


def _new_workflow():
    return str(
        db.session.execute(
            text("INSERT INTO ai.workflows (id) VALUES (gen_random_uuid()) RETURNING id")
        ).scalar()
    )


def _new_execution(app, status="running", workflow_id=None):
    """Create a workflow (unless given) and an execution row; return (execution_id, workflow_id)."""
    wf_id = workflow_id or _new_workflow()
    eid = str(uuid.uuid4())
    db.session.execute(
        text(
            "INSERT INTO ai.workflow_executions (id, workflow_id, status, input) "
            "VALUES (:id, :wid, :st, '{}'::jsonb)"
        ),
        {"id": eid, "wid": wf_id, "st": status},
    )
    db.session.commit()
    return eid, wf_id


def _exec_status(eid):
    return db.session.execute(
        text("SELECT status FROM ai.workflow_executions WHERE id = :id"), {"id": eid}
    ).scalar()


# --- store DB helpers ------------------------------------------------------


def test_run_state_round_trips(app):
    with app.app_context():
        eid, _ = _new_execution(app)
        state = {"saved_outputs": {"a": {"value": 1}}, "visits": {"gate": 1}}
        store.save_run_state(eid, state)
        assert store.get_run_state(eid) == state


def test_record_pending_marks_the_run_awaiting(app):
    with app.app_context():
        eid, wf_id = _new_execution(app)
        store.record_pending(
            execution_id=eid,
            workflow_id=wf_id,
            block_id="gate",
            visit=1,
            approvers={"roles": ["owner"], "users": []},
            allow_self_approve=False,
            initiator={"user_id": "u1"},
            summary={"will_run": []},
            deadline=datetime.now(UTC) + timedelta(hours=24),
        )
        assert _exec_status(eid) == "awaiting_approval"
        row = db.session.execute(
            text("SELECT status, block_id FROM ai.workflow_approvals WHERE execution_id = :e"),
            {"e": eid},
        ).fetchone()
        assert row.status == "pending" and row.block_id == "gate"


def test_decide_is_first_answer_wins(app):
    with app.app_context():
        eid, wf_id = _new_execution(app, status="awaiting_approval")
        store.record_pending(
            execution_id=eid,
            workflow_id=wf_id,
            block_id="gate",
            visit=1,
            approvers={"roles": ["owner"], "users": []},
            allow_self_approve=False,
            initiator=None,
            summary={"will_run": []},
            deadline=datetime.now(UTC) + timedelta(hours=24),
        )
        aid = str(
            db.session.execute(
                text("SELECT id FROM ai.workflow_approvals WHERE execution_id = :e"), {"e": eid}
            ).scalar()
        )
        first = store.decide(aid, "approved", {"user_id": "u-a"}, "ok")
        second = store.decide(aid, "denied", {"user_id": "u-b"}, "no")
        assert first is True and second is False
        row = db.session.execute(
            text(
                "SELECT status, decided_by->>'user_id' AS who "
                "FROM ai.workflow_approvals WHERE execution_id = :e"
            ),
            {"e": eid},
        ).fetchone()
        assert row.status == "approved" and row.who == "u-a"


def test_expire_due_and_cancel(app):
    with app.app_context():
        eid, wf_id = _new_execution(app, status="awaiting_approval")
        store.record_pending(
            execution_id=eid,
            workflow_id=wf_id,
            block_id="gate",
            visit=1,
            approvers={"roles": []},
            allow_self_approve=False,
            initiator=None,
            summary={},
            deadline=datetime.now(UTC) - timedelta(hours=1),
        )
        swept = store.expire_due()
        assert any(str(r["execution_id"]) == eid for r in swept)
        assert (
            db.session.execute(
                text("SELECT status FROM ai.workflow_approvals WHERE execution_id = :e"), {"e": eid}
            ).scalar()
            == "expired"
        )

        eid2, wf2 = _new_execution(app, status="awaiting_approval")
        store.record_pending(
            execution_id=eid2,
            workflow_id=wf2,
            block_id="gate",
            visit=1,
            approvers={"roles": []},
            allow_self_approve=False,
            initiator=None,
            summary={},
            deadline=datetime.now(UTC) + timedelta(hours=24),
        )
        store.cancel_run(eid2)
        assert _exec_status(eid2) == "cancelled"


# --- drive(): start -> suspend -> resume, through the store ----------------

_BLOCKS = [
    {"id": "start", "type": "const", "config": {"value": 1}},
    {
        "id": "gate",
        "type": "approval",
        "name": "Spend approval",
        "config": {"approvers_roles": ["owner"]},
    },
    {
        "id": "charge",
        "type": "const",
        "name": "Charge card",
        "config": {"value": "done", "message": "charge now", "api_key": "sk-secret"},
    },
    {"id": "skip", "type": "const", "config": {"value": "no"}},
]
_EDGES = [
    {"source_block_id": "start", "target_block_id": "gate"},
    {"source_block_id": "gate", "target_block_id": "charge", "condition": "approve"},
    {"source_block_id": "gate", "target_block_id": "skip", "condition": "deny"},
]


def _drive(eid, wf_id):
    return asyncio.run(
        run.drive(
            execution_id=eid,
            workflow_id=wf_id,
            snapshot_blocks=_BLOCKS,
            snapshot_edges=_EDGES,
            variables={},
            services={},
            initiator={"user_id": "u-boss"},
        )
    )


def test_drive_suspends_then_resumes_to_the_same_result(app):
    with app.app_context():
        eid, wf_id = _new_execution(app)

        first = _drive(eid, wf_id)
        assert first.status == "suspended" and first.suspended_at == "gate"
        assert _exec_status(eid) == "awaiting_approval"
        assert _Const.runs.get("charge", 0) == 0  # the action behind the gate did not run

        # The approver's view: the charge step, its secret hidden, its plain field shown.
        summary = db.session.execute(
            text("SELECT summary FROM ai.workflow_approvals WHERE execution_id = :e"), {"e": eid}
        ).scalar()
        if isinstance(summary, str):
            summary = json.loads(summary)
        step = summary["will_run"][0]
        assert step["block_id"] == "charge" and step["values"]["message"] == "charge now"
        assert "hidden" in step["values"]["api_key"]

        # Decide approve, then resume.
        aid = str(
            db.session.execute(
                text("SELECT id FROM ai.workflow_approvals WHERE execution_id = :e"), {"e": eid}
            ).scalar()
        )
        store.decide(aid, "approved", {"user_id": "u-owner", "roles": ["owner"]}, None)
        _Const.runs = {}
        second = _drive(eid, wf_id)
        assert second.status == "completed"
        assert second.outputs["charge"] == {"value": "done"}
        assert "skip" not in second.outputs
        assert _Const.runs.get("start", 0) == 0  # replayed, not re-run
        assert _Const.runs.get("charge", 0) == 1  # ran exactly once

        # Parity: same final result as an uninterrupted auto-approved run.
        full = asyncio.run(
            wa.run_resumable(
                name=wf_id,
                snapshot_blocks=_BLOCKS,
                snapshot_edges=_EDGES,
                variables={},
                services={},
                saved_outputs={},
                decisions={wa.decision_key("gate", 1): "approve"},
            )
        )
        assert full.outputs["charge"] == second.outputs["charge"]
