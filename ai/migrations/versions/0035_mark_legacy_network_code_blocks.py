"""Mark the workflow code blocks that were written before the move to the code runner.

From this release a workflow's code block runs in the code runner (no network, a smaller set of
packages, and it must be switched on). That is enough of a change that EVERY block written before
the move keeps running the old in-process way, marked ``config.socket_legacy = true``, until the
owner migrates it; only a new or changed block uses the runner. A new or changed block is marked (or
refused) when its workflow is saved, but a block that already exists and is never re-saved would
reach its first run after the update with no mark, be sent to the runner, and fail (a networkless
run, a missing package, or the runner switched off) — an unattended nightly workflow would break
without a word.

So mark them here, once, during the update, before the service takes its first run. Every code block
that exists at this moment, read from what is stored (``needs_legacy_mark``, the same test the save
path uses). Setting the mark again changes nothing, so the pass is safe to repeat; a restore or copy
from a pre-move backup brings the migration's older ``alembic_version`` with it, so the pass runs
again at the next start. A new server has no such blocks and stays closed.

Revision ID: 0035
Revises: 0034
Create Date: 2026-12-27
"""

import json

import sqlalchemy as sa
from alembic import op

from agentic_project_service.services.workflow_code import needs_legacy_mark

revision = "0035"
down_revision = "0034"
branch_labels = None
depends_on = None

# Brief row locks only; keep the boot from hanging behind a long reader (see 0033's note).
_LOCK_TIMEOUT = "SET LOCAL lock_timeout = '10s'"
_LOCK_TIMEOUT_DEFAULT = "SET LOCAL lock_timeout TO DEFAULT"


# Note: this marks every pre-existing code block, not only the network ones; ``needs_legacy_mark``
# carries that rule. The file name is kept for its revision chain.
def _config(value):
    if isinstance(value, dict):
        return value
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            return None
    return None


def upgrade():
    conn = op.get_bind()
    op.execute(_LOCK_TIMEOUT)
    rows = conn.execute(
        sa.text("SELECT id, config FROM ai.workflow_blocks WHERE type = 'code'")
    ).fetchall()
    for block_id, raw in rows:
        config = _config(raw)
        if config is None or not needs_legacy_mark(config):
            continue
        conn.execute(
            sa.text(
                "UPDATE ai.workflow_blocks "
                "SET config = jsonb_set(config, '{socket_legacy}', 'true'::jsonb) "
                "WHERE id = :id"
            ),
            {"id": block_id},
        )
    op.execute(_LOCK_TIMEOUT_DEFAULT)


def downgrade():
    # Back to the old binary: no block carries the mark.
    op.execute(_LOCK_TIMEOUT)
    op.execute(
        "UPDATE ai.workflow_blocks SET config = config - 'socket_legacy' "
        "WHERE type = 'code' AND config ? 'socket_legacy'"
    )
    op.execute(_LOCK_TIMEOUT_DEFAULT)
