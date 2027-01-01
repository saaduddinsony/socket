"""Test configuration and fixtures for the project service."""

import os

# Pin litellm's model cost map to the copy shipped inside the pinned wheel,
# BEFORE anything can `import litellm`.
#
# litellm reads this variable once, at import time (litellm/__init__.py ->
# get_model_cost_map()). Without it, importing litellm fetches
# model_prices_and_context_window.json from GitHub over the network, so every
# test that asks litellm what a model costs or whether it exists is really
# asserting against whatever upstream published this morning. That is how
# tests/unit/test_llm_model_choices.py came to fail on an unchanged main: the
# moment upstream dropped three model ids from the live map, 9 of its tests
# went red on every open PR. test_copilot_picker_models.py and
# test_boot_picker_cost_guard.py read the same registry and had the same
# exposure; they were green only because their entries survived that edit.
#
# Set here, in the top-level conftest, rather than in a per-directory conftest,
# in the test modules, in the CI job env or in a pytest-env ini block: pytest
# loads this file before collecting any test module underneath tests/, whatever
# the invocation (`pytest`, `pytest tests/unit`, a single file, `-k ...`, any
# cwd, with or without uv), and it is the earliest point in that sequence that
# runs repo-owned code. A CI-only env entry would leave local runs on the
# network; a module-level os.environ line only wins if that module happens to
# be the first thing to import litellm.
#
# Assigned, not setdefault()-ed, so the suite cannot be pushed back onto the
# network by an exported LITELLM_LOCAL_MODEL_COST_MAP=False. The pinned wheel's
# copy is the map the tests mean to assert against; checking the live map for
# drift is a separate, deliberate job, not something a stray shell export
# should turn every unit run into.
os.environ["LITELLM_LOCAL_MODEL_COST_MAP"] = "True"

from pathlib import Path  # noqa: E402

from dotenv import load_dotenv  # noqa: E402

# Load .env from the repo root so POSTGRES_PASSWORD is available
# without having to pass it on every pytest invocation.
_env_path = Path(__file__).resolve().parents[3] / ".env"
if _env_path.exists():
    load_dotenv(_env_path, override=False)

# Set environment variables BEFORE any app imports
_pg_password = os.environ.get("POSTGRES_PASSWORD", "postgres")
os.environ.setdefault(
    "DATABASE_URL",
    f"postgresql+psycopg://supabase_admin:{_pg_password}@localhost:5432/postgres_test",
)
os.environ.setdefault("CELERY_BROKER_URL", "memory://")
os.environ.setdefault("CELERY_RESULT_BACKEND", "cache+memory://")
os.environ.setdefault("JWT_SECRET", "test-secret")
os.environ.setdefault("STORAGE_URL", "http://localhost:5000/storage/v1")

# Refuse early if DATABASE_URL points at the dev `postgres` DB (issue #164).
from tests._db_safety import assert_safe_test_database  # noqa: E402

assert_safe_test_database(os.environ["DATABASE_URL"])

import uuid  # noqa: E402

import pytest  # noqa: E402
from sqlalchemy import text  # noqa: E402

from agentic_project_service.db import db  # noqa: E402
from agentic_project_service.main import create_app  # noqa: E402
from agentic_project_service.services import billing_port  # noqa: E402
from tests.support.billing import RecordingBillingAdapter  # noqa: E402
from tests.support.citation_schema import ensure_citation_schema  # noqa: E402


# ---------------------------------------------------------------------------
# Core fixtures
# ---------------------------------------------------------------------------


@pytest.fixture(scope="session")
def app():
    """Create the Flask application for testing.

    Bootstraps the ``ai`` schema and ORM tables on session start.
    Requires a running Postgres (``make up`` brings up the full stack).
    """
    application = create_app()
    application.config["TESTING"] = True

    with application.app_context():
        # Ensure schema + pgvector extension exist
        db.session.execute(text("CREATE SCHEMA IF NOT EXISTS ai"))
        db.session.execute(text("CREATE EXTENSION IF NOT EXISTS vector"))
        # Base objects the deployment's base schema (volumes/db/ai_schema.sql, loaded by the
        # Postgres image) provides but the ORM does not declare, so the suite runs on a bare
        # Postgres (CI, or a local run without `make up`) exactly as it does on the full stack:
        #  - ai.trigger_set_updated_at(): the updated_at trigger function the base tables use.
        #  - an auth.uid() stub so any RLS policy created below can reference it; the suite runs as
        #    a superuser and bypasses RLS, so a NULL-returning stub is enough.
        db.session.execute(
            text(
                "CREATE OR REPLACE FUNCTION ai.trigger_set_updated_at() RETURNS TRIGGER AS $$ "
                "BEGIN NEW.updated_at = NOW(); RETURN NEW; END; $$ LANGUAGE plpgsql"
            )
        )
        db.session.execute(text("CREATE SCHEMA IF NOT EXISTS auth"))
        db.session.execute(
            text(
                "CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE "
                "AS $$ SELECT NULL::uuid $$"
            )
        )
        db.session.commit()

        # Create all ORM-defined tables (ai.sources, ai.agents, etc.)
        db.metadata.create_all(db.engine)
        db.session.commit()

        # ai.message_citations has no ORM model; build it the way migrations do.
        ensure_citation_schema(db.session)

        # ai.workflow_blocks and ai.workflow_edges are declared only in the base schema too. The
        # code block tests read and write them, so they have the same columns here.
        db.session.execute(
            text(
                "CREATE TABLE IF NOT EXISTS ai.workflow_blocks ("
                "id UUID NOT NULL DEFAULT gen_random_uuid(), "
                "workflow_id UUID NOT NULL REFERENCES ai.workflows(id) ON DELETE CASCADE, "
                "type VARCHAR(50) NOT NULL, name VARCHAR(255), "
                "position_x REAL DEFAULT 0, position_y REAL DEFAULT 0, "
                "config JSONB DEFAULT '{}', enabled BOOLEAN DEFAULT TRUE, "
                "created_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (workflow_id, id))"
            )
        )
        db.session.execute(
            text(
                "CREATE TABLE IF NOT EXISTS ai.workflow_edges ("
                "id UUID PRIMARY KEY DEFAULT gen_random_uuid(), "
                "workflow_id UUID NOT NULL REFERENCES ai.workflows(id) ON DELETE CASCADE, "
                "source_block_id UUID NOT NULL, target_block_id UUID NOT NULL, "
                "source_handle VARCHAR(50) DEFAULT 'output', "
                "target_handle VARCHAR(50) DEFAULT 'input', condition VARCHAR(255), "
                "created_at TIMESTAMPTZ DEFAULT NOW())"
            )
        )

        # ai.workflow_block_logs is declared only in the base schema (no ORM model), and the
        # observability/log tests write to it. It references the ORM-created workflow_executions,
        # so it is built after create_all.
        db.session.execute(
            text(
                "CREATE TABLE IF NOT EXISTS ai.workflow_block_logs ("
                "id UUID PRIMARY KEY DEFAULT gen_random_uuid(), "
                "execution_id UUID NOT NULL REFERENCES ai.workflow_executions(id) ON DELETE CASCADE, "
                "block_id UUID NOT NULL, block_type VARCHAR(50) NOT NULL, block_name VARCHAR(255), "
                "status VARCHAR(50) NOT NULL CHECK (status IN ('success','error','skipped')), "
                "execution_order INTEGER NOT NULL, duration_ms REAL, "
                "input JSONB DEFAULT '{}', output JSONB DEFAULT '{}', error TEXT, "
                "config_snapshot JSONB DEFAULT '{}', created_at TIMESTAMPTZ DEFAULT NOW(), "
                "agent_run_id UUID, model VARCHAR(128), prompt_tokens INT, completion_tokens INT, "
                "reasoning_tokens INT, total_tokens INT)"
            )
        )

        # ai.workflow_block_secrets (migration 0037) holds each block's sealed header secrets off the
        # graph; it has no ORM model, so build it here like its sibling workflow tables.
        db.session.execute(
            text(
                "CREATE TABLE IF NOT EXISTS ai.workflow_block_secrets ("
                "workflow_id UUID NOT NULL REFERENCES ai.workflows(id) ON DELETE CASCADE, "
                "block_id UUID NOT NULL, value_encrypted TEXT NOT NULL, address_origin TEXT, "
                "updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), "
                "PRIMARY KEY (workflow_id, block_id))"
            )
        )
        db.session.execute(
            text(
                "CREATE TABLE IF NOT EXISTS ai.workflow_block_scrub_progress ("
                "table_name TEXT PRIMARY KEY, last_id UUID, "
                "done BOOLEAN NOT NULL DEFAULT FALSE, "
                "updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())"
            )
        )
        db.session.commit()

    yield application


@pytest.fixture
def client(app):
    """Flask test client.

    Uses the client as a context manager so the application context remains
    active for the full duration of the test. This lets tests call
    ``db.session`` directly after making requests without wrapping every
    DB access in an explicit ``app.app_context()`` block.
    """
    with app.test_client() as c:
        yield c


@pytest.fixture
def auth_headers():
    """Request headers with a fake Bearer token."""
    return {
        "Authorization": "Bearer fake-token",
        "Content-Type": "application/json",
    }


@pytest.fixture
def mock_auth(mocker):
    """Mock JWT auth so every request authenticates with the service role key.

    That is how the dashboard and trusted backends call every management
    route. Returns a generated ``user_id`` (carried as ``sub``) for tests that
    need one; use ``mock_user_auth`` to act as an end user instead.
    """
    test_user_id = str(uuid.uuid4())
    mocker.patch(
        "agentic_project_service.auth.decode_jwt",
        return_value={"sub": test_user_id, "role": "service_role", "is_service_role": True},
    )
    return test_user_id


@pytest.fixture
def mock_user_auth(mocker):
    """Mock JWT auth so every request authenticates as an end user.

    End users may only call the conversation routes, scoped to their own
    sessions and runs. Returns the generated ``user_id`` so tests can assert
    ownership.
    """
    test_user_id = str(uuid.uuid4())
    mocker.patch(
        "agentic_project_service.auth.decode_jwt",
        return_value={"sub": test_user_id, "role": "authenticated"},
    )
    return test_user_id


# ---------------------------------------------------------------------------
# DB cleanup (runs after every test)
# ---------------------------------------------------------------------------


# Tables the cleanup below empties, most-dependent first. Not all of them exist
# in every database this suite runs against: the `app` fixture bootstraps with
# `db.metadata.create_all`, which builds the ORM-declared tables only, while a
# few of these are declared in the deployment's base schema instead
# (`workflow_block_logs` is the current example). TRUNCATE names every table in
# one statement, so a single missing one would fail the whole teardown; the
# list is intersected with what the database actually has.
_CLEANUP_TABLES = (
    "workflow_block_logs",
    "workflow_executions",
    "hooks",
    "orchestration_runs",
    "orchestration_sessions",
    "orchestration_entities",
    "orchestrations",
    "agent_runs",
    "agent_sessions",
    "agent_mcp_servers",
    "agent_tools",
    "agent_knowledge_bases",
    "context_handlers",
    "enrichment_configs",
    "embeddings",
    "chunks",
    "full_documents",
    "page_index_nodes",
    "page_index_toc",
    "graph_index_nodes",
    "graph_index_toc",
    "doc2json_documents",
    "indexed_sources",
    "sources",
    "knowledge_bases",
    "agents",
    "tools",
    "ai_provider_keys",
    "project_copilot_sessions",
    "project_copilot_messages",
)


@pytest.fixture(autouse=True)
def db_cleanup(app):
    """Truncate all ai-schema tables between tests."""
    yield
    with app.app_context():
        present = {
            row[0]
            for row in db.session.execute(
                text("SELECT table_name FROM information_schema.tables WHERE table_schema = 'ai'")
            )
        }
        targets = [name for name in _CLEANUP_TABLES if name in present]
        db.session.execute(
            text("TRUNCATE " + ", ".join(f'"ai".{name}' for name in targets) + " CASCADE")
        )
        db.session.commit()


# ---------------------------------------------------------------------------
# Convenience record fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def test_source(app):
    """Insert an already-extracted source directly into the DB."""
    source_id = str(uuid.uuid4())
    with app.app_context():
        db.session.execute(
            text(
                """
                INSERT INTO "ai".sources
                    (id, name, file_type, storage_path, extraction_status)
                VALUES
                    (:id, :name, :file_type, :storage_path, 'extracted')
                """
            ),
            {
                "id": source_id,
                "name": "test.pdf",
                "file_type": "application/pdf",
                "storage_path": "sources/test.pdf",
            },
        )
        db.session.commit()
    return {"id": source_id, "name": "test.pdf"}


@pytest.fixture
def test_indexed_source(app, test_source, test_knowledge_base):
    """Insert an indexed_source row linking a source to a knowledge base."""
    indexed_source_id = str(uuid.uuid4())
    with app.app_context():
        db.session.execute(
            text(
                """
                INSERT INTO "ai".indexed_sources
                    (id, source_id, knowledge_base_id, index_status)
                VALUES
                    (:id, :source_id, :kb_id, 'completed')
                """
            ),
            {
                "id": indexed_source_id,
                "source_id": test_source["id"],
                "kb_id": test_knowledge_base["id"],
            },
        )
        db.session.commit()
    return {
        "id": indexed_source_id,
        "source_id": test_source["id"],
        "kb_id": test_knowledge_base["id"],
    }


@pytest.fixture
def test_agent(client, mock_auth, auth_headers):
    """Create a test agent via the API."""
    resp = client.post(
        "/api/agents",
        json={"name": "Test Agent", "model": "gpt-4o-mini"},
        headers=auth_headers,
    )
    assert resp.status_code == 201
    return resp.get_json()


@pytest.fixture
def test_knowledge_base(client, mock_auth, auth_headers):
    """Create a test knowledge base via the API."""
    resp = client.post(
        "/api/knowledge-bases",
        json={"name": "Test KB"},
        headers=auth_headers,
    )
    assert resp.status_code == 201
    return resp.get_json()


# ---------------------------------------------------------------------------
# Billing-port test isolation
# ---------------------------------------------------------------------------


@pytest.fixture
def recording_billing():
    """Install a RecordingBillingAdapter for the test; restore the prior adapter after."""
    saved = billing_port.get_billing_adapter()
    rec = RecordingBillingAdapter()
    billing_port.set_billing_adapter(rec)
    yield rec
    billing_port.set_billing_adapter(saved)


@pytest.fixture(autouse=True)
def _billing_adapter_isolation():
    """Backstop: save/restore the module-global billing adapter around EVERY test.
    test_billing_bootstrap.py calls create_app() -> install_billing() (Task 3),
    which registers the CloudBillingAdapter and does NOT reset it; create_app()
    runs in many tests, so without this any later test that assumes the no-op
    default becomes order-dependent. recording_billing restores too, but it is
    opt-in — this autouse fixture covers the rest."""
    saved = billing_port.get_billing_adapter()
    yield
    billing_port.set_billing_adapter(saved)
