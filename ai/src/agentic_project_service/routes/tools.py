"""Tool CRUD endpoints."""

import logging
from urllib.parse import urlsplit

from flask import Blueprint, jsonify, request

from ..auth import require_service_role
from ..db import db
from ..models.tenant import Tool
from ..services.encryption import HEADER_SET_MASK
from ..tools.builtin import BUILTIN_TOOL_DEFINITIONS

logger = logging.getLogger(__name__)

tools_bp = Blueprint("tools", __name__, url_prefix="/api/tools")


def _same_origin(url_a: str | None, url_b: str | None) -> bool:
    """True when two endpoints share scheme + host + port. A header kept under a mask is bound to the
    endpoint it was entered for; if the endpoint moves to a new origin the stored value is dropped so
    a secret is never silently re-sent to a different host."""
    try:
        a, b = urlsplit(url_a or ""), urlsplit(url_b or "")
    except ValueError:
        return False
    return (a.scheme, a.hostname, a.port) == (b.scheme, b.hostname, b.port)


def _strip_masked_headers(config: dict | None) -> dict:
    """Drop any header left at the mask placeholder — used on create, where there is no stored value
    to keep, so the literal mask is never saved as a header value."""
    cfg = dict(config or {})
    headers = cfg.get("headers")
    if isinstance(headers, dict):
        cfg["headers"] = {k: v for k, v in headers.items() if v != HEADER_SET_MASK}
    return cfg


def _merge_masked_headers(
    new_config: dict | None, stored_config: dict, *, origin_changed: bool = False
) -> dict:
    """On update, a header left at the mask means "keep the stored value", so saving the form
    without retyping a secret does not wipe it. Non-header config is taken as sent. A masked value
    is dropped (forcing re-entry) when the endpoint moved to a new origin, or when the stored value
    can't be read (``stored_config`` empty because decryption failed) — a secret is never carried to
    a new host or silently kept behind an unreadable key."""
    cfg = dict(new_config or {})
    headers = cfg.get("headers")
    if isinstance(headers, dict):
        stored_headers = stored_config.get("headers") or {}
        merged = {}
        for name, value in headers.items():
            if value == HEADER_SET_MASK:
                if not origin_changed and name in stored_headers:
                    merged[name] = stored_headers[name]
                # origin changed or unreadable → drop, require re-entry
            else:
                merged[name] = value
        cfg["headers"] = merged
    return cfg


@tools_bp.route("", methods=["POST"])
@require_service_role
def create_tool():
    data = request.get_json()
    name = data.get("name")
    description = data.get("description")
    tool_type = data.get("type")
    input_schema = data.get("input_schema")

    if not all([name, description, tool_type, input_schema]):
        return (
            jsonify({"error": "name, description, type, and input_schema are required"}),
            400,
        )

    tool = Tool(
        name=name,
        description=description,
        type=tool_type,
        input_schema=input_schema,
    )
    # A fresh tool has no stored header to keep, so drop any masked placeholder a client echoed.
    db.session.add(tool)
    db.session.flush()  # assign the row id so the headers seal to (this row, endpoint origin)
    tool.set_config(_strip_masked_headers(data.get("config", {})))
    db.session.commit()

    return (
        jsonify(
            {
                "id": str(tool.id),
                "name": tool.name,
                "description": tool.description,
                "type": tool.type,
                "input_schema": tool.input_schema,
                "config": tool.masked_config(),
                "config_headers_unreadable": tool.headers_unreadable(),
                "created_at": (tool.created_at.isoformat() if tool.created_at else None),
            }
        ),
        201,
    )


@tools_bp.route("", methods=["GET"])
@require_service_role
def list_tools():
    builtins = [
        {
            "id": None,
            "name": d["name"],
            "description": d["description"],
            "type": "builtin",
            "input_schema": d["input_schema"],
            "config": {},
        }
        for d in BUILTIN_TOOL_DEFINITIONS
    ]
    custom_tools = Tool.query.all()
    customs = [
        {
            "id": str(t.id),
            "name": t.name,
            "description": t.description,
            "type": t.type,
            "input_schema": t.input_schema,
            "config": t.masked_config(),
            "config_headers_unreadable": t.headers_unreadable(),
            "created_at": (t.created_at.isoformat() if t.created_at else None),
        }
        for t in custom_tools
    ]
    return jsonify({"tools": builtins + customs})


@tools_bp.route("/<tool_id>", methods=["GET"])
@require_service_role
def get_tool(tool_id: str):
    tool = db.session.get(Tool, tool_id)
    if not tool:
        return jsonify({"error": "Tool not found"}), 404
    return jsonify(
        {
            "id": str(tool.id),
            "name": tool.name,
            "description": tool.description,
            "type": tool.type,
            "input_schema": tool.input_schema,
            "config": tool.masked_config(),
            "config_headers_unreadable": tool.headers_unreadable(),
        }
    )


@tools_bp.route("/<tool_id>", methods=["PUT"])
@require_service_role
def update_tool(tool_id: str):
    tool = db.session.get(Tool, tool_id)
    if not tool:
        return jsonify({"error": "Tool not found"}), 404
    data = request.get_json()
    for field in ["name", "description", "input_schema"]:
        if field in data:
            setattr(tool, field, data[field])
    if "config" in data:
        # Old endpoint from the non-secret stored config (no decrypt needed for the origin check).
        old_endpoint = (tool.config or {}).get("endpoint")
        new_endpoint = (data["config"] or {}).get("endpoint")
        origin_changed = not _same_origin(old_endpoint, new_endpoint)
        try:
            stored = tool.get_config()
        except Exception:
            stored = {}  # unreadable: masks can't be resolved → require re-entry
        tool.set_config(
            _merge_masked_headers(data["config"], stored, origin_changed=origin_changed)
        )
    db.session.commit()
    return jsonify({"id": str(tool.id), "name": tool.name})


@tools_bp.route("/<tool_id>", methods=["DELETE"])
@require_service_role
def delete_tool(tool_id: str):
    tool = db.session.get(Tool, tool_id)
    if not tool:
        return jsonify({"error": "Tool not found"}), 404
    db.session.delete(tool)
    db.session.commit()
    return jsonify({"deleted": True})
