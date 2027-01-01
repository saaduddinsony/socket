"""Migration 0039 adds the workflow-approvals table, the run_state checkpoint, and the two new
execution statuses — and reverses cleanly.

Runs the migration's ``upgrade()`` and ``downgrade()`` against the test Postgres through an Alembic
operations context, the same way the 0035 test does (the pytest ``app`` fixture builds ORM tables
only, so a migration-made table is not there otherwise). Proves, in one self-cleaning pass:
- upgrade creates ``ai.workflow_approvals`` and the ``run_state`` column, and the status CHECK now
  admits ``awaiting_approval`` and ``cancelled``;
- downgrade drops both and narrows the status set back, so the two new statuses are refused again.

Skipped where the test DB is not configured (the ``app`` fixture provides it).
"""

import importlib.util
import uuid
from pathlib import Path

from alembic.operations import Operations
from alembic.runtime.migration import MigrationContext
from sqlalchemy import text

from agentic_project_service.db import db

_MIGRATION = (
    Path(__file__).resolve().parents[1]
    / "migrations"
    / "versions"
    / "0039_add_workflow_approvals.py"
)

# workflow_executions is ORM-created without the migration columns on a bare DB; ensure the shape
# 0039 touches before applying it (matches the real column shape migrations build in production).
_ENSURE = """
CREATE TABLE IF NOT EXISTS ai.workflows (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE IF NOT EXISTS ai.workflow_executions (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS workflow_id uuid;
ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS status varchar(50) NOT NULL DEFAULT 'running';
"""


def _migration():
    spec = importlib.util.spec_from_file_location("migration_0036", _MIGRATION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _run(fn_name):
    conn = db.session.connection()
    ctx = MigrationContext.configure(conn)
    with Operations.context(Operations(ctx)):
        getattr(_migration(), fn_name)()


def _regclass(name):
    return db.session.execute(text(f"SELECT to_regclass('{name}')")).scalar()


def _has_column(table, column):
    return db.session.execute(
        text(
            "SELECT 1 FROM information_schema.columns "
            "WHERE table_schema='ai' AND table_name=:t AND column_name=:c"
        ),
        {"t": table, "c": column},
    ).scalar()


def _status_accepted(status):
    """Can an execution row carry this status? (the CHECK constraint decides)."""
    from sqlalchemy.exc import IntegrityError

    try:
        db.session.execute(
            text("INSERT INTO ai.workflow_executions (id, status) VALUES (:id, :s)"),
            {"id": str(uuid.uuid4()), "s": status},
        )
        db.session.commit()
        return True
    except IntegrityError:
        db.session.rollback()  # the CHECK constraint refused the status
        return False


def test_0036_upgrade_then_downgrade(app):
    with app.app_context():
        for stmt in filter(str.strip, _ENSURE.split(";")):
            db.session.execute(text(stmt))
        db.session.commit()
        # Start from a known-down state so the test is self-contained on a reused DB.
        if _regclass("ai.workflow_approvals") is not None:
            _run("downgrade")
            db.session.commit()

        try:
            _run("upgrade")
            db.session.commit()
            assert _regclass("ai.workflow_approvals") is not None
            assert _has_column("workflow_executions", "run_state")
            assert _status_accepted("awaiting_approval")
            assert _status_accepted("cancelled")

            # Downgrade needs no rows in the new statuses (the narrowed CHECK is re-added).
            db.session.execute(
                text(
                    "DELETE FROM ai.workflow_executions WHERE status IN ('awaiting_approval','cancelled')"
                )
            )
            db.session.commit()
            _run("downgrade")
            db.session.commit()
            assert _regclass("ai.workflow_approvals") is None
            assert not _has_column("workflow_executions", "run_state")
            assert not _status_accepted("awaiting_approval")
        finally:
            # Leave the schema upgraded so the rest of the suite (the store/drive test) finds it.
            if _regclass("ai.workflow_approvals") is None:
                _run("upgrade")
                db.session.commit()
