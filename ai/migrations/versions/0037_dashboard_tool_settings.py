"""HTTP tools that were made in the dashboard get the names of settings that the service reads.

The dashboard saved ``endpoint_url``, ``http_method`` and ``timeout``. The service reads
``endpoint``, ``method`` and ``timeout_seconds``, so those tools had no address to call. This runs
before the start-up sweep of headers, which ties a header to the tool's address.

Revision ID: 0037
Revises: 0036
Create Date: 2027-01-01
"""

from alembic import op

revision = "0037"
down_revision = "0036"
branch_labels = None
depends_on = None

RENAME = """
UPDATE ai.tools
SET config = (config - 'endpoint_url' - 'http_method' - 'timeout')
  || jsonb_strip_nulls(jsonb_build_object(
       'endpoint', config->'endpoint_url',
       'method', config->'http_method',
       'timeout_seconds', config->'timeout'))
WHERE config ? 'endpoint_url' AND NOT config ? 'endpoint'
"""


def upgrade():
    op.execute(RENAME)


def downgrade():
    pass  # Nothing reads the old names
