"""Migration 0037: tools made in the dashboard get the settings' names that the service reads."""

import importlib.util
import uuid
from pathlib import Path

from sqlalchemy import text

from agentic_project_service.db import db
from agentic_project_service.models.tenant import Tool

MIGRATION = Path(__file__).parents[1] / "migrations/versions/0037_dashboard_tool_settings.py"


def _rename_sql() -> str:
    spec = importlib.util.spec_from_file_location("m0037", MIGRATION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.RENAME


def _tool(config) -> uuid.UUID:
    tool = Tool(name="t", description="d", type="http", input_schema={}, config=config)
    db.session.add(tool)
    db.session.commit()
    return tool.id


def test_dashboard_names_become_the_ones_the_service_reads(app):
    with app.app_context():
        old = _tool(
            {
                "endpoint_url": "https://api.example.com/a",
                "http_method": "PUT",
                "timeout": 12,
                "headers": {"x-auth": "v"},
            }
        )
        right = _tool({"endpoint": "https://api.example.com/b", "method": "GET"})
        for _ in range(2):  # a restored backup runs it again
            db.session.execute(text(_rename_sql()))
            db.session.commit()
        db.session.expire_all()
        assert db.session.get(Tool, old).config == {
            "endpoint": "https://api.example.com/a",
            "method": "PUT",
            "timeout_seconds": 12,
            "headers": {"x-auth": "v"},
        }
        assert db.session.get(Tool, right).config == {
            "endpoint": "https://api.example.com/b",
            "method": "GET",
        }
