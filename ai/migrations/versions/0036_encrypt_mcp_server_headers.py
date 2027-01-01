"""Store MCP-server, custom-tool and http-hook headers encrypted, off the plaintext columns.

Auth headers for MCP servers (``agent_mcp_servers``), custom HTTP tools (``tools.config['headers']``)
and http hooks (``hooks.config['headers']``) are stored encrypted in a ``headers_encrypted`` column
(``services.encryption``, the same app/env key as the provider keys) and stripped from the plaintext
columns. They are shown back only as set, never by value, and decrypted only on the call path.

This migration only adds the columns. Moving existing values into them is a start-up self-heal
(``services.mcp_header_migration``), run on every start rather than once, so a restored backup is
re-encrypted whatever its ``alembic_version`` says, and a missing encryption key fails closed
(plaintext left in place, no call runs) instead of bricking the upgrade.

Revision ID: 0036
Revises: 0035
Create Date: 2027-01-01
"""

from alembic import op

revision = "0036"
down_revision = "0035"
branch_labels = None
depends_on = None


def upgrade():
    # Idempotent: a restore or copy from an older backup brings an older alembic_version, so this
    # runs again; IF NOT EXISTS keeps that safe.
    op.execute("ALTER TABLE ai.agent_mcp_servers ADD COLUMN IF NOT EXISTS headers_encrypted text")
    op.execute("ALTER TABLE ai.tools ADD COLUMN IF NOT EXISTS headers_encrypted text")
    op.execute("ALTER TABLE ai.hooks ADD COLUMN IF NOT EXISTS headers_encrypted text")


def downgrade():
    op.drop_column("hooks", "headers_encrypted", schema="ai")
    op.drop_column("tools", "headers_encrypted", schema="ai")
    op.drop_column("agent_mcp_servers", "headers_encrypted", schema="ai")
