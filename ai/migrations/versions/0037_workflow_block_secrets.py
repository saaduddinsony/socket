"""Hold workflow-block header secrets in their own table, off the graph.

A general_api/api_call/response block's typed header secrets are stored encrypted in
``ai.workflow_block_secrets`` (``services.workflow_block_secrets``), one row per
(workflow_id, block_id), instead of in ``ai.workflow_blocks.config``. The graph keeps only masked
names and references, so the snapshots, diffs, logs and exports built from it never carry a value.
The encrypted blob is bound to the block and its address, so a moved address or a row copied under
another id fails to decrypt and surfaces as "needs its headers again".

This migration only creates the table. Moving existing graph headers into it is a start-up self-heal
(``services.workflow_block_secrets.sweep_existing_workflow_block_headers``), run on every start like
the header self-heal, so a restored backup is re-sealed whatever its ``alembic_version`` says and a
missing key fails closed.

Revision ID: 0037
Revises: 0036
Create Date: 2027-01-01
"""

from alembic import op

revision = "0037"
down_revision = "0036"
branch_labels = None
depends_on = None


def upgrade():
    # Idempotent (a restore from an older backup re-runs this): IF NOT EXISTS throughout.
    op.execute(
        """
        CREATE TABLE IF NOT EXISTS ai.workflow_block_secrets (
            workflow_id uuid NOT NULL REFERENCES ai.workflows(id) ON DELETE CASCADE,
            block_id uuid NOT NULL,
            value_encrypted text NOT NULL,
            address_origin text,
            updated_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY (workflow_id, block_id)
        )
        """
    )
    # Progress for the background scrub of header values in old snapshots/diffs/logs/executions, so a
    # restart resumes instead of re-scanning whole tables every start.
    op.execute(
        """
        CREATE TABLE IF NOT EXISTS ai.workflow_block_scrub_progress (
            table_name text PRIMARY KEY,
            last_id uuid,
            done boolean NOT NULL DEFAULT false,
            updated_at timestamptz NOT NULL DEFAULT now()
        )
        """
    )


def downgrade():
    op.execute("DROP TABLE IF EXISTS ai.workflow_block_scrub_progress")
    op.execute("DROP TABLE IF EXISTS ai.workflow_block_secrets")
