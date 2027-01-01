"""Durable human-approval for workflows: a pending-approval table and a run-state column.

A workflow that holds an ``approval`` block runs on the worker and can stop to wait for a person.
``ai.workflow_approvals`` is one row per time an approval block is reached; ``run_state`` on the
execution holds the frozen graph snapshot and the checkpoint (finished outputs and started marks)
so the run resumes after a restart. The execution status gains ``awaiting_approval`` and
``cancelled``.

Revision ID: 0039
Revises: 0038
Create Date: 2026-12-27
"""

from alembic import op

revision = "0039"
down_revision = "0038"
branch_labels = None
depends_on = None

_LOCK_TIMEOUT = "SET LOCAL lock_timeout = '10s'"
_LOCK_TIMEOUT_DEFAULT = "SET LOCAL lock_timeout TO DEFAULT"


def upgrade():
    op.execute(_LOCK_TIMEOUT)

    # Widen the execution status set (drop the old CHECK, add the new one).
    op.execute(
        "ALTER TABLE ai.workflow_executions DROP CONSTRAINT IF EXISTS workflow_executions_status_check"
    )
    op.execute(
        "ALTER TABLE ai.workflow_executions ADD CONSTRAINT workflow_executions_status_check "
        "CHECK (status IN ('pending','running','completed','failed','awaiting_approval','cancelled'))"
    )

    # The frozen graph snapshot + the checkpoint (saved outputs, visit counts, started marks).
    op.execute("ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS run_state JSONB")
    # A heartbeat, touched each time a leg makes progress (checkpoint) and at each claim, so the
    # deadline sweep can tell a run whose worker died (no progress for longer than the leg timeout)
    # from one that is still working, and rescue the first without re-running a live one.
    op.execute("ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS last_progress_at TIMESTAMPTZ")

    op.execute("""
        CREATE TABLE IF NOT EXISTS ai.workflow_approvals (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            execution_id UUID NOT NULL REFERENCES ai.workflow_executions(id) ON DELETE CASCADE,
            workflow_id UUID NOT NULL REFERENCES ai.workflows(id) ON DELETE CASCADE,
            block_id VARCHAR(255) NOT NULL,
            visit INTEGER NOT NULL DEFAULT 1,
            status VARCHAR(20) NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','approved','denied','expired','cancelled')),
            approvers JSONB NOT NULL DEFAULT '{}',
            allow_self_approve BOOLEAN NOT NULL DEFAULT FALSE,
            initiator JSONB,
            summary JSONB,
            deadline TIMESTAMPTZ,
            decided_by JSONB,
            -- The signed decider statement that authorized this decision, kept so the run driver
            -- can verify it again before it resumes. A status flipped to 'approved' by hand (the
            -- SQL editor runs as a superuser and can write this table) carries no valid statement,
            -- so the resume refuses it.
            decided_statement JSONB,
            decided_at TIMESTAMPTZ,
            reason TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (execution_id, block_id, visit)
        )
    """)
    # One pending approval per execution at a time; the sweep scans by deadline.
    op.execute(
        "CREATE INDEX IF NOT EXISTS idx_ai_workflow_approvals_pending "
        "ON ai.workflow_approvals (status, deadline)"
    )
    op.execute(
        "CREATE INDEX IF NOT EXISTS idx_ai_workflow_approvals_exec "
        "ON ai.workflow_approvals (execution_id)"
    )

    # Only the AI service (service_role) touches this table. An approval row carries the approver
    # rule, the run's initiator and a signed decision statement, so it is not for an authenticated
    # reader (a read-only SQL login maps to a limited role and must never reach these); nothing here
    # is served to the browser directly -- the dashboard reads approvals through the AI service.
    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON ai.workflow_approvals TO service_role")

    op.execute(_LOCK_TIMEOUT_DEFAULT)


def downgrade():
    op.execute(_LOCK_TIMEOUT)
    # End any waiting or cancelled runs cleanly BEFORE narrowing the CHECK, so the restored
    # constraint (which knows neither status) does not fail or strand rows. A paused run cannot
    # resume once run_state is dropped, so it ends as failed.
    op.execute(
        "UPDATE ai.workflow_executions SET status = 'failed', "
        "completed_at = COALESCE(completed_at, NOW()) "
        "WHERE status IN ('awaiting_approval','cancelled')"
    )
    op.execute("DROP TABLE IF EXISTS ai.workflow_approvals")
    op.execute("ALTER TABLE ai.workflow_executions DROP COLUMN IF EXISTS run_state")
    op.execute("ALTER TABLE ai.workflow_executions DROP COLUMN IF EXISTS last_progress_at")
    op.execute(
        "ALTER TABLE ai.workflow_executions DROP CONSTRAINT IF EXISTS workflow_executions_status_check"
    )
    op.execute(
        "ALTER TABLE ai.workflow_executions ADD CONSTRAINT workflow_executions_status_check "
        "CHECK (status IN ('pending','running','completed','failed'))"
    )
    op.execute(_LOCK_TIMEOUT_DEFAULT)
