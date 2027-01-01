"""Updating a server from before the code-runner move marks every pre-move code block.

Simulates the case the migration exists for: a server running a release from before the move has a
workflow with code blocks. After the update, EVERY pre-move code block must be marked
``socket_legacy`` so its first run takes the old in-process way instead of failing in the runner
(no network, a smaller package set, must be switched on) — and this must happen during the update,
not when the workflow is next saved.

The migration (0035) runs that marking. Here we seed such a workflow, run the migration's
``upgrade()`` against the live database through an Alembic operations context, and check the marks.
Needs the test Postgres (the ``app`` fixture); skipped where it is not configured.
"""

import importlib.util
import json
import uuid
from pathlib import Path

import pytest
from alembic.operations import Operations
from alembic.runtime.migration import MigrationContext
from sqlalchemy import text

from agentic_project_service.db import db

_MIGRATION = (
    Path(__file__).resolve().parents[1]
    / "migrations"
    / "versions"
    / "0035_mark_legacy_network_code_blocks.py"
)


def _load_migration():
    spec = importlib.util.spec_from_file_location("migration_0035", _MIGRATION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _run(fn_name):
    """Run the migration's upgrade/downgrade against the test DB, as Alembic would at start-up."""
    module = _load_migration()
    conn = db.session.connection()
    ctx = MigrationContext.configure(conn)
    with Operations.context(Operations(ctx)):
        getattr(module, fn_name)()


def _seed():
    wf_id = db.session.execute(
        text("INSERT INTO ai.workflows (id) VALUES (gen_random_uuid()) RETURNING id")
    ).scalar()
    # Block ids are uuids in the real schema (migration 0007), so seed real uuids and hand them back.
    ids = {name: str(uuid.uuid4()) for name in ("net", "calc", "marked", "api")}
    blocks = [
        # a code block from before the move that reaches the network (no mark yet)
        {"id": ids["net"], "type": "code", "config": {"code": "import requests\noutput = requests"}},
        # a code block that only computes (also kept on the old way -> marked)
        {"id": ids["calc"], "type": "code", "config": {"code": "output = input_data"}},
        # a network code block already marked (must be left exactly as it is)
        {
            "id": ids["marked"],
            "type": "code",
            "config": {"code": "import httpx\noutput = 1", "socket_legacy": True},
        },
        # a non-code block (must never be touched)
        {"id": ids["api"], "type": "api_call", "config": {"url": "https://example.com"}},
    ]
    for b in blocks:
        db.session.execute(
            text(
                "INSERT INTO ai.workflow_blocks (id, workflow_id, type, name, config, enabled) "
                "VALUES (:id, :wid, :type, :type, CAST(:config AS jsonb), true)"
            ),
            {"id": b["id"], "wid": wf_id, "type": b["type"], "config": json.dumps(b["config"])},
        )
    db.session.commit()
    return ids


def _legacy(block_id):
    return db.session.execute(
        text("SELECT config->>'socket_legacy' FROM ai.workflow_blocks WHERE id = :id"),
        {"id": block_id},
    ).scalar()


@pytest.fixture
def seeded(app):
    with app.app_context():
        yield _seed()


def test_update_marks_every_pre_move_code_block(app, seeded):
    with app.app_context():
        _run("upgrade")
        assert _legacy(seeded["net"]) == "true"  # marked during the update
        assert _legacy(seeded["calc"]) == "true"  # the compute block is kept on the old way too
        assert _legacy(seeded["marked"]) == "true"  # already marked, unchanged
        assert _legacy(seeded["api"]) is None  # non-code block untouched


def test_the_mark_is_safe_to_repeat(app, seeded):
    with app.app_context():
        _run("upgrade")
        _run("upgrade")  # a second pass changes nothing
        assert _legacy(seeded["net"]) == "true"
        assert _legacy(seeded["calc"]) == "true"


def test_downgrade_returns_to_the_old_binary(app, seeded):
    with app.app_context():
        _run("upgrade")
        _run("downgrade")
        # no code block carries the mark after a downgrade
        assert _legacy(seeded["net"]) is None
        assert _legacy(seeded["marked"]) is None
        assert _legacy(seeded["calc"]) is None
