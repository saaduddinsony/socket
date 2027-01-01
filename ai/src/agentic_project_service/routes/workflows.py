"""Workflow management and execution routes for the project service."""

import asyncio
import json
import logging
import uuid
from datetime import UTC, datetime
from typing import Any

from flask import Blueprint, Response, jsonify, request, stream_with_context
from sqlalchemy import text

from ..auth import require_service_role
from ..db import AI_SCHEMA, db
from ..services import billing_port as billing
from ..services.llm_availability import check_model_available
from ..services.rate_limit import rate_limit_executions
from ..services.run_context import (
    reset_run_id,
    set_run_id,
)
from ..services.run_gate import admit_run
from ..services.workflow_approval import APPROVAL_BLOCK_TYPE
from ..services.workflow_run_approval import (
    detect_cycle,
    has_approval_block,
    has_orchestration_block,
)
from ._workflow_helpers import (
    ErrorCode,
    build_block_logs,
    build_workflow_from_db,
    charge_workflow_blocks,
    error_response,
    get_final_output,
    load_blocks,
    load_edges,
    make_agent_run_recorder,
    make_services,
    persist_block_logs,
    serialize_outputs,
)

# Pre-op estimate. v1.5 smoke-test bump from 51 mc — see
# orchestrations.py:_ORCHESTRATION_RUN_ESTIMATED_COST for full rationale.
# 2,000 mc ≈ $0.02 covers a workflow with ~2 average LLM-driven blocks
# (workflow_run dispatch fee + 1-2 agent blocks). Bigger workflows can
# still overrun mid-stream (post-charge architectural limitation).
_WORKFLOW_RUN_ESTIMATED_COST = 2_000

# Conservative per-block max cost for pre-check scaling. Block dispatch fees
# range from 1-5 credits in the catalog; LLM-completion blocks add llm_call
# recoup (~30-60 credits per call for typical models). 75 covers both.
_WORKFLOW_PER_BLOCK_MAX_CREDITS: int = 75

# Floor when block lookup fails or workflow has 0 blocks (rare).
_WORKFLOW_FALLBACK_ESTIMATE: int = _WORKFLOW_RUN_ESTIMATED_COST  # 2000

logger = logging.getLogger(__name__)

EXECUTION_TIMEOUT = 300  # 5 min for HTTP-triggered runs
STREAM_EXECUTION_TIMEOUT = 600  # 10 min for streaming runs

workflows_bp = Blueprint("workflows", __name__, url_prefix="/api/workflows")


# ---------------------------------------------------------------------------
# Pre-checks & Helpers
# ---------------------------------------------------------------------------


def _workflow_pre_check(workflow_id: str) -> None:
    """Pre-op balance check that scales with the workflow's actual block count.

    Replaces the fixed 2000-credit pre-check that allowed a 100-block workflow
    on a 100-credit customer to run to completion before billing caught up.
    Routed through the billing port — the no-op adapter makes this inert in
    OSS/unit-test/local-dev builds; the cloud adapter enforces the cap.
    """
    try:
        blocks = load_blocks(workflow_id)
    except Exception as exc:
        logger.error(
            "load_blocks failed for workflow=%s during pre-check; failing closed: %s",
            workflow_id,
            exc,
        )
        from werkzeug.exceptions import ServiceUnavailable

        raise ServiceUnavailable(
            "Balance check failed (workflow block lookup error). Retry shortly."
        )
    estimated_cost = max(
        _WORKFLOW_FALLBACK_ESTIMATE,
        len(blocks) * _WORKFLOW_PER_BLOCK_MAX_CREDITS,
    )
    billing.check_balance(estimated_cost=estimated_cost)


# ---------------------------------------------------------------------------
# CRUD
# ---------------------------------------------------------------------------


@workflows_bp.route("/legacy-code-blocks", methods=["GET"])
@require_service_role
def legacy_code_blocks():
    """Socket: the code blocks still running the old in-process way, for the server owner.

    A code block that reaches the network keeps running next to the AI service until it is moved
    to an API block. This lists them by workflow so the owner can clear them before turning the old
    way off (SOCKET_WORKFLOW_CODE_LEGACY=off).
    """
    rows = db.session.execute(
        text(f"""
            SELECT b.workflow_id, w.name AS workflow_name, b.id, b.name
            FROM "{AI_SCHEMA}".workflow_blocks b
            JOIN "{AI_SCHEMA}".workflows w ON w.id = b.workflow_id
            WHERE b.type = 'code' AND (b.config->>'socket_legacy') = 'true'
            ORDER BY w.name, b.name
        """)
    ).fetchall()
    from collections import OrderedDict

    workflows: OrderedDict = OrderedDict()
    for workflow_id, workflow_name, block_id, block_name in rows:
        entry = workflows.setdefault(
            workflow_id, {"workflow_id": workflow_id, "workflow_name": workflow_name, "blocks": []}
        )
        entry["blocks"].append({"id": block_id, "name": block_name or ""})

    from ..services.workflow_code import legacy_allowed

    return jsonify(
        {
            "legacy_enabled": legacy_allowed(),
            "workflows": list(workflows.values()),
            "count": sum(len(w["blocks"]) for w in workflows.values()),
        }
    )


@workflows_bp.route("", methods=["GET"])
@require_service_role
def list_workflows():
    """List all workflows, paginated, with execution aggregates."""
    from ..services.list_params import ListParamsError, escape_like, parse_list_params

    try:
        limit, offset, q, sort, order = parse_list_params(
            request,
            sort_allowed={"created_at", "name", "updated_at", "last_execution_at"},
        )
    except ListParamsError as e:
        return jsonify({"error": str(e)}), e.status

    where_clause = ""
    params: dict = {"limit": limit, "offset": offset}
    if q:
        where_clause = "WHERE w.name ILIKE :q_like"
        params["q_like"] = f"%{escape_like(q)}%"

    # `last_execution_at` is a computed column; reference it by SELECT alias.
    if sort == "last_execution_at":
        order_by = f"last_execution_at {order.upper()} NULLS LAST, w.id ASC"
    else:
        order_by = f"w.{sort} {order.upper()}, w.id ASC"

    count_sql = f'SELECT COUNT(*) FROM "{AI_SCHEMA}".workflows w {where_clause}'
    total = db.session.execute(text(count_sql), params).scalar()

    rows_sql = f"""
        SELECT
          w.id, w.name, w.description, w.variables, w.version, w.color,
          w.created_at, w.updated_at, w.state, w.schedule_config,
          (SELECT COUNT(*) FROM "{AI_SCHEMA}".workflow_executions WHERE workflow_id = w.id) AS execution_count,
          (SELECT MAX(created_at) FROM "{AI_SCHEMA}".workflow_executions WHERE workflow_id = w.id) AS last_execution_at
        FROM "{AI_SCHEMA}".workflows w
        {where_clause}
        ORDER BY {order_by}
        LIMIT :limit OFFSET :offset
    """
    rows = db.session.execute(text(rows_sql), params)

    workflows = []
    for row in rows:
        workflows.append(
            {
                "id": str(row.id),
                "name": row.name,
                "description": row.description,
                "variables": row.variables,
                "version": row.version,
                "color": row.color,
                "created_at": row.created_at.isoformat() if row.created_at else None,
                "updated_at": row.updated_at.isoformat() if row.updated_at else None,
                "state": row.state or "internal",
                "schedule_config": row.schedule_config,
                "execution_count": int(row.execution_count),
                "last_execution_at": row.last_execution_at.isoformat()
                if row.last_execution_at
                else None,
            }
        )

    return jsonify(
        {
            "workflows": workflows,
            "total": total,
            "limit": limit,
            "offset": offset,
        }
    )


@workflows_bp.route("", methods=["POST"])
@require_service_role
def create_workflow():
    """Create a new workflow."""
    data = request.get_json() or {}
    if not data.get("name"):
        return jsonify({"error": "Name is required"}), 400

    wf_id = str(uuid.uuid4())
    db.session.execute(
        text(f"""
            INSERT INTO "{AI_SCHEMA}".workflows (id, name, description, variables, color)
            VALUES (:id, :name, :description, CAST(:variables AS jsonb), :color)
        """),
        {
            "id": wf_id,
            "name": data["name"],
            "description": data.get("description"),
            "variables": json.dumps(data.get("variables", {})),
            "color": data.get("color"),
        },
    )
    db.session.commit()
    return jsonify({"id": wf_id, "name": data["name"]}), 201


@workflows_bp.route("/<workflow_id>", methods=["GET"])
@require_service_role
def get_workflow(workflow_id: str):
    """Get a workflow with its blocks and edges."""
    row = db.session.execute(
        text(f"""
            SELECT id, name, description, variables, version, color,
                   created_at, updated_at, state, schedule_config
            FROM "{AI_SCHEMA}".workflows WHERE id = :id
        """),
        {"id": workflow_id},
    ).fetchone()

    if not row:
        return error_response("Workflow not found", ErrorCode.WORKFLOW_NOT_FOUND, 404)

    blocks = load_blocks(workflow_id)
    edges = load_edges(workflow_id)

    # Socket: tell the editor, per block, about its sealed headers (set/needs re-entry/reference
    # address) so it can hint at the block rather than leaving it to surface only in a run's log.
    from ..services.workflow_block_secrets import header_status_for_editor

    for block in blocks:
        status = header_status_for_editor(
            workflow_id, block["id"], block["type"], block.get("config") or {}
        )
        if status is not None:
            block["header_status"] = status

    return jsonify(
        {
            "id": str(row[0]),
            "name": row[1],
            "description": row[2],
            "variables": row[3],
            "version": row[4],
            "color": row[5],
            "created_at": row[6].isoformat() if row[6] else None,
            "updated_at": row[7].isoformat() if row[7] else None,
            "state": row[8] or "internal",
            "schedule_config": row[9],
            "blocks": blocks,
            "edges": edges,
        }
    )


@workflows_bp.route("/<workflow_id>", methods=["PATCH"])
@require_service_role
def update_workflow(workflow_id: str):
    """Update workflow metadata."""
    data = request.get_json() or {}
    sets = []
    params: dict[str, Any] = {"id": workflow_id}

    for field in ("name", "description", "color"):
        if field in data:
            sets.append(f"{field} = :{field}")
            params[field] = data[field]
    if "variables" in data:
        sets.append("variables = CAST(:variables AS jsonb)")
        params["variables"] = json.dumps(data["variables"])

    if not sets:
        return jsonify({"error": "No fields to update"}), 400

    db.session.execute(
        text(f'UPDATE "{AI_SCHEMA}".workflows SET {", ".join(sets)} WHERE id = :id'),
        params,
    )
    db.session.commit()
    return jsonify({"ok": True})


@workflows_bp.route("/<workflow_id>", methods=["DELETE"])
@require_service_role
def delete_workflow(workflow_id: str):
    """Delete a workflow and its blocks/edges (cascade)."""
    db.session.execute(
        text(f'DELETE FROM "{AI_SCHEMA}".workflows WHERE id = :id'),
        {"id": workflow_id},
    )
    db.session.commit()
    return "", 204


# ---------------------------------------------------------------------------
# Deploy / Undeploy / Arm
# ---------------------------------------------------------------------------


@workflows_bp.route("/<workflow_id>/deploy", methods=["POST"])
@require_service_role
def deploy_workflow(workflow_id: str):
    """Set workflow state to deployed (webhooks always listening)."""
    # Extract schedule config from the starter block
    starter_row = db.session.execute(
        text(f"""
            SELECT config FROM "{AI_SCHEMA}".workflow_blocks
            WHERE workflow_id = :wid AND type = 'starter'
            LIMIT 1
        """),
        {"wid": workflow_id},
    ).fetchone()

    schedule_config = None
    if starter_row and starter_row[0]:
        cfg = starter_row[0]
        if cfg.get("schedule_enabled"):
            sched: dict[str, Any] = {
                "enabled": True,
                "type": cfg.get("schedule_type", "interval"),
                "timezone": cfg.get("schedule_timezone", "UTC"),
                "start_at": cfg.get("schedule_start_at") or None,
                "end_at": cfg.get("schedule_end_at") or None,
                "max_runs": None,
            }
            raw_max = cfg.get("schedule_max_runs")
            try:
                sched["max_runs"] = int(raw_max) if raw_max else None
            except (ValueError, TypeError):
                sched["max_runs"] = None
            if sched["max_runs"] is not None:
                sched["max_runs"] = max(1, sched["max_runs"])
            if sched["type"] == "interval":
                raw_val = cfg.get("schedule_interval_value")
                try:
                    val = int(raw_val) if raw_val else 5
                except (ValueError, TypeError):
                    val = 5
                val = max(1, val)
                unit = cfg.get("schedule_interval_unit", "minutes")
                multiplier = {"minutes": 60, "hours": 3600, "days": 86400}
                sched["interval_seconds"] = max(60, val * multiplier.get(unit, 60))
                sched["cron"] = None
            else:
                sched["interval_seconds"] = None
                sched["cron"] = cfg.get("schedule_cron", "0 * * * *")
            schedule_config = sched

    result = db.session.execute(
        text(f"""
            UPDATE "{AI_SCHEMA}".workflows
            SET state = 'deployed', webhook_armed_until = NULL,
                schedule_config = CAST(:sched AS jsonb),
                schedule_run_count = 0
            WHERE id = :id
            RETURNING id
        """),
        {"id": workflow_id, "sched": json.dumps(schedule_config)},
    ).fetchone()
    if not result:
        return jsonify({"error": "Workflow not found"}), 404
    db.session.commit()
    return jsonify({"ok": True, "state": "deployed"})


@workflows_bp.route("/<workflow_id>/undeploy", methods=["POST"])
@require_service_role
def undeploy_workflow(workflow_id: str):
    """Set workflow state back to internal (webhooks dormant)."""
    result = db.session.execute(
        text(f"""
            UPDATE "{AI_SCHEMA}".workflows
            SET state = 'internal', webhook_armed_until = NULL,
                schedule_config = NULL, last_scheduled_at = NULL
            WHERE id = :id
            RETURNING id
        """),
        {"id": workflow_id},
    ).fetchone()
    if not result:
        return jsonify({"error": "Workflow not found"}), 404
    db.session.commit()
    return jsonify({"ok": True, "state": "internal"})


@workflows_bp.route("/<workflow_id>/arm", methods=["POST"])
@require_service_role
def arm_webhook(workflow_id: str):
    """Arm the webhook for a single execution (10-minute TTL)."""
    result = db.session.execute(
        text(f"""
            UPDATE "{AI_SCHEMA}".workflows
            SET webhook_armed_until = NOW() + interval '10 minutes'
            WHERE id = :id
            RETURNING webhook_armed_until
        """),
        {"id": workflow_id},
    ).fetchone()
    if not result:
        return jsonify({"error": "Workflow not found"}), 404
    db.session.commit()
    logger.info("Webhook armed: workflow=%s armed_until=%s", workflow_id, result[0])
    return jsonify({"ok": True, "armed_until": result[0].isoformat()})


# ---------------------------------------------------------------------------
# Graph save
# ---------------------------------------------------------------------------


@workflows_bp.route("/<workflow_id>/graph", methods=["PUT"])
@require_service_role
def save_graph(workflow_id: str):
    """Save the full graph (blocks + edges) for a workflow."""
    data = request.get_json() or {}
    blocks = data.get("blocks", [])
    edges = data.get("edges", [])

    # Verify workflow exists
    exists = db.session.execute(
        text(f'SELECT 1 FROM "{AI_SCHEMA}".workflows WHERE id = :id'),
        {"id": workflow_id},
    ).fetchone()
    if not exists:
        return error_response("Workflow not found", ErrorCode.WORKFLOW_NOT_FOUND, 404)

    # Validate required fields
    for b in blocks:
        if "id" not in b or "type" not in b:
            return error_response(
                "Each block must have 'id' and 'type'",
                ErrorCode.VALIDATION_ERROR,
                400,
            )
    for e in edges:
        if "source" not in e or "target" not in e:
            return error_response(
                "Each edge must have 'source' and 'target'",
                ErrorCode.VALIDATION_ERROR,
                400,
            )

    # Validate block types against engine registry
    from agentic.workflow.block import BlockRegistry

    for b in blocks:
        if BlockRegistry.get(b["type"]) is None:
            return error_response(
                f"Unknown block type: {b['type']}",
                ErrorCode.VALIDATION_ERROR,
                400,
            )

    # Socket: a code block runs in the code runner; validate and mark the exceptions at save time
    from ..services.workflow_code import CodeBlockRefused, check_on_save

    # Block ids are uuids in the schema (migration 0007); psycopg returns uuid.UUID while the
    # request carries a string (any case). Key by the canonical uuid so a stored block matches its
    # request, or every stored block reads as new and a pre-move block loses its mark or is refused.
    def _norm_id(value):
        try:
            return str(uuid.UUID(str(value)))
        except (ValueError, AttributeError, TypeError):
            return str(value)

    prior_config = {
        _norm_id(row[0]): (row[1] or {})
        for row in db.session.execute(
            text(f'SELECT id, config FROM "{AI_SCHEMA}".workflow_blocks WHERE workflow_id = :wid'),
            {"wid": workflow_id},
        ).fetchall()
    }
    for b in blocks:
        try:
            b["config"] = check_on_save(
                b["type"], b.get("config") or {}, prior_config.get(_norm_id(b.get("id")))
            )
        except CodeBlockRefused as refused:
            return error_response(str(refused), ErrorCode.VALIDATION_ERROR, 400)

    # Socket: seal each block's typed header secrets out of the graph into workflow_block_secrets,
    # leaving masked names + references in config so snapshots/diffs/logs/exports carry no value.
    from ..services.workflow_block_secrets import seal_block_config

    for b in blocks:
        b["config"] = seal_block_config(workflow_id, b["id"], b["type"], b.get("config") or {})

    # Validate edge references point to blocks in this graph
    block_ids = {b["id"] for b in blocks}
    for e in edges:
        if e["source"] not in block_ids or e["target"] not in block_ids:
            return error_response(
                "Edge references a block not in this graph",
                ErrorCode.VALIDATION_ERROR,
                400,
            )

    # Socket: gate an approval block's outgoing edges at save. A bare edge from an approval block
    # becomes its "approve" edge (or "deny" when the handle says so), and any other label is
    # refused, so the saved graph can never run its next step on no-answer or after a denial. The
    # run-time resolver gates again (for graphs saved before this), but refusing here gives the
    # editor a clear message instead of a run that fails later.
    approval_block_ids = {
        b["id"] for b in blocks if b.get("type") == APPROVAL_BLOCK_TYPE
    }
    for e in edges:
        if e["source"] not in approval_block_ids:
            continue
        cond = e.get("condition")
        if cond in (None, ""):
            handle = str(e.get("sourceHandle") or "").lower()
            cond = handle if handle in ("approve", "deny") else "approve"
        if cond not in ("approve", "deny"):
            return error_response(
                "An edge leaving an approval step must be labelled 'approve' or 'deny'.",
                ErrorCode.VALIDATION_ERROR,
                400,
            )
        e["condition"] = cond

    # Socket: refuse a graph where a step after an approval gate can ALSO be reached without passing
    # the gate (a parallel edge from the starter, another branch, etc.). The engine runs a block as
    # soon as any one incoming edge is satisfied, so such a step would run with no approval -- the
    # gate bypassed. (See the fail-closed test list, case J1.)
    if approval_block_ids:
        from ..services.workflow_run_approval import find_approval_bypass

        bypassed = find_approval_bypass(blocks, edges)
        if bypassed is not None:
            return error_response(
                "A step after an approval can also be reached without it, so the approval would be "
                "skipped. Every path to a step that follows an approval must go through that "
                "approval.",
                ErrorCode.VALIDATION_ERROR,
                400,
            )

    # Socket: the engine is a strict DAG, so refuse a loop at save with a clear message rather than
    # letting it fail mid-run. (A step that should run many times over a list is a later feature.)
    if detect_cycle(block_ids, edges):
        return error_response(
            "This workflow has a loop. A workflow runs top to bottom, with no edge pointing back "
            "to an earlier step; remove the edge that loops back.",
            ErrorCode.VALIDATION_ERROR,
            400,
        )

    # Socket: a team-of-agents (orchestration) block resolves each member agent's instructions and
    # tool addresses live when it runs, and those cannot yet be frozen the way a single agent's are.
    # So a run that paused for approval could resume into a team whose members were changed after the
    # approver signed. Until that is covered, refuse the combination at save with a plain message.
    if has_approval_block(blocks) and has_orchestration_block(blocks):
        return error_response(
            "A workflow with an approval block can't also contain a team-of-agents block yet. "
            "Remove one of them.",
            ErrorCode.VALIDATION_ERROR,
            400,
        )

    # Clear existing blocks and edges
    db.session.execute(
        text(f'DELETE FROM "{AI_SCHEMA}".workflow_edges WHERE workflow_id = :wid'),
        {"wid": workflow_id},
    )
    db.session.execute(
        text(f'DELETE FROM "{AI_SCHEMA}".workflow_blocks WHERE workflow_id = :wid'),
        {"wid": workflow_id},
    )

    # Insert blocks
    for b in blocks:
        db.session.execute(
            text(f"""
                INSERT INTO "{AI_SCHEMA}".workflow_blocks
                    (id, workflow_id, type, name, position_x, position_y, config, enabled)
                VALUES
                    (:id, :wid, :type, :name, :px, :py, CAST(:config AS jsonb), :enabled)
            """),
            {
                "id": b["id"],
                "wid": workflow_id,
                "type": b["type"],
                "name": b.get("name", ""),
                "px": b.get("position", {}).get("x", 0),
                "py": b.get("position", {}).get("y", 0),
                "config": json.dumps(b.get("config", {})),
                "enabled": b.get("enabled", True),
            },
        )

    # Insert edges
    for e in edges:
        db.session.execute(
            text(f"""
                INSERT INTO "{AI_SCHEMA}".workflow_edges
                    (id, workflow_id, source_block_id, target_block_id,
                     source_handle, target_handle, condition)
                VALUES
                    (:id, :wid, :src, :tgt, :sh, :th, :cond)
            """),
            {
                "id": e.get("id", str(uuid.uuid4())),
                "wid": workflow_id,
                "src": e["source"],
                "tgt": e["target"],
                "sh": e.get("sourceHandle", "output"),
                "th": e.get("targetHandle", "input"),
                "cond": e.get("condition"),
            },
        )

    # Bump version
    db.session.execute(
        text(f'UPDATE "{AI_SCHEMA}".workflows SET version = version + 1 WHERE id = :id'),
        {"id": workflow_id},
    )
    db.session.commit()

    return jsonify({"ok": True, "blocks": len(blocks), "edges": len(edges)})


# ---------------------------------------------------------------------------
# Execution
# ---------------------------------------------------------------------------


def _started_by(initiator: object) -> dict:
    """A plain description of how a run began, for the approver. Only a member start names a person;
    every other start says the starter is not a person, so a machine-started run is never mistaken
    for one the approver themselves kicked off."""
    if isinstance(initiator, dict):
        kind = initiator.get("kind")
        if kind == "member" or (kind is None and initiator.get("user_id")):
            return {"kind": "member", "user_id": initiator.get("user_id"),
                    "label": "Started by a signed-in member."}
        if kind == "webhook":
            return {"kind": "webhook", "label": "Started by a webhook; the starter isn't a person."}
        if kind == "schedule":
            return {"kind": "schedule", "label": "Started on a schedule; the starter isn't a person."}
        if kind == "service":
            return {"kind": "service",
                    "label": "Started with a service key; the starter isn't known."}
    return {"kind": "unknown", "label": "The starter isn't known."}


def _verified_initiator(data: dict, workflow_id: str) -> dict | None:
    """The signed-in member who started the run, from a signed statement ONLY, never the body.

    The initiator is who may NOT self-approve later, so a caller must not be able to set or clear it
    by writing the body. The dashboard signs an ``act: "initiate"`` statement for the signed-in
    member, verified here with the approval signing key; a raw ``initiator`` body field is ignored.
    Returns a member initiator, or None when no valid statement is present. A missing initiator is
    NOT automatically safe: is_authorized can only refuse a self-approval when it knows who started
    the run, so a run with no known member starter is the LOOSER case. The project-api proxy
    therefore refuses a member-started execute that carries no valid statement; a run that legitimately
    has no member (a webhook, a schedule, a direct service-key call) records that its starter is not a
    person, which is shown to the approver.
    """
    from ..services.workflow_approval_store import verify_initiator_assertion

    who = verify_initiator_assertion(data.get("initiator_assertion"), workflow_id=workflow_id)
    if who is None:
        return None
    return {"kind": "member", "user_id": who.user_id, "roles": list(who.roles)}


@workflows_bp.route("/<workflow_id>/execute", methods=["POST"])
@require_service_role
@admit_run
@rate_limit_executions
def execute_workflow(workflow_id: str):
    """Execute a workflow synchronously and return the result."""
    data = request.get_json() or {}
    input_variables = data.get("variables", data.get("input", {}))

    # Pre-op balance check (free-tier hard cap) via the billing port.
    # Propagates 402/503 to the caller before any workflow side-effects so
    # callers don't get a half-run. The no-op adapter makes this inert in
    # OSS/unit-test/local-dev builds.
    _workflow_pre_check(workflow_id)

    from ..services.workflow_block_sealing import redact_secret_values, reset_resolved_secrets

    reset_resolved_secrets()  # clear any prior run's resolved header secrets before this run
    wf = build_workflow_from_db(workflow_id)
    if wf is None:
        return error_response("Workflow not found", ErrorCode.WORKFLOW_NOT_FOUND, 404)

    # Build block name/config maps for logs
    blocks_data = load_blocks(workflow_id)

    # Socket: refuse a run that mixes an approval block with a team-of-agents (orchestration) block,
    # before any execution row is created. A team's members resolve live when the block runs, and
    # cannot yet be frozen the way a single agent's definition is, so a run that paused for approval
    # could resume into a team changed after the approver signed. (Also refused at save.)
    if has_approval_block(blocks_data) and has_orchestration_block(blocks_data):
        return error_response(
            "A workflow with an approval block can't also contain a team-of-agents block yet. "
            "Remove one of them.",
            ErrorCode.VALIDATION_ERROR,
            400,
        )

    # Fail fast on any agent block whose resolved model has neither a project
    # BYOK key nor a platform env key. ``build_workflow_from_db`` already
    # resolves each agent block's model from its linked agent row; we mirror
    # that lookup here and check each one BEFORE creating the
    # workflow_executions row so a BYOK-only model doesn't leave an orphan
    # "running" execution behind on 400.
    for block in blocks_data:
        if block.get("type") != "agent":
            continue
        cfg = block.get("config") or {}
        block_model = cfg.get("model")
        if not block_model and cfg.get("agent_id"):
            agent_row = db.session.execute(
                text(f'SELECT model FROM "{AI_SCHEMA}".agents WHERE id = :id'),
                {"id": cfg["agent_id"]},
            ).fetchone()
            block_model = agent_row[0] if agent_row else None
        if block_model:
            check_model_available(block_model)

    # Only store input if a Starter block exists
    has_entry = any(b["type"] in ("starter", "webhook") for b in blocks_data)
    exec_input = input_variables if has_entry else None

    # Create execution record
    exec_id = str(uuid.uuid4())
    now = datetime.now(UTC)
    db.session.execute(
        text(f"""
            INSERT INTO "{AI_SCHEMA}".workflow_executions
                (id, workflow_id, status, input, started_at)
            VALUES (:id, :wid, 'running', CAST(:input AS jsonb), :started)
        """),
        {"id": exec_id, "wid": workflow_id, "input": json.dumps(exec_input), "started": now},
    )
    db.session.commit()
    edges_data = load_edges(workflow_id)

    # Socket: a workflow with an approval block can wait hours for a person, so it cannot run inside
    # this request. Hand it to a background task and return at once; the client polls the execution
    # state (GET .../executions/<id>/state) and answers through the approvals routes.
    if has_approval_block(blocks_data):
        from ..tasks.workflow_approvals import run_workflow_with_approvals

        # A direct service-role call (not through the dashboard proxy) carries no member statement;
        # record that the starter is not a person, so the approver is not misled into a self-approval.
        initiator = _verified_initiator(data, workflow_id) or {"kind": "service"}
        run_workflow_with_approvals.delay(exec_id, workflow_id, input_variables, initiator)
        return (
            jsonify(
                {
                    "execution_id": exec_id,
                    "status": "running",
                    "awaiting_approval": True,
                    "message": (
                        "This workflow needs an approval; it runs in the background. "
                        "Poll the execution state for progress."
                    ),
                }
            ),
            202,
        )

    # Bind workflow exec_id as the billing run_id for the entire async run.
    # asyncio.run() copies the current Context into the loop, so coroutines
    # spawned inside the workflow engine (and any inner agent runs that
    # don't re-bind) see this run_id when deriving idempotency keys.
    # Reset in finally so a worker pod reuse never inherits stale state.
    #
    # Retry-determinism caveat: each HTTP POST to this endpoint generates
    # a FRESH ``exec_id = str(uuid.uuid4())``. So a user-triggered HTTP
    # retry of the same logical request produces a different exec_id ->
    # different idempotency keys -> WILL double-charge. The in-loop
    # idempotency this run_id buys protects only against PS-side bounded
    # retries (HTTP timeout / 5xx → credits_client retries 3x with the
    # SAME idempotency_key). Threading a client-supplied Idempotency-Key
    # header through into ``exec_id`` would extend protection to HTTP
    # retries; deferred to a follow-up per spec line 139.
    _wf_run_id_token = set_run_id(exec_id)
    try:
        auth_token = request.headers.get("Authorization", "").removeprefix("Bearer ").strip()

        recorder, agent_run_ids_by_block = make_agent_run_recorder(exec_id, log_context="sync")
        services = make_services(auth_token=auth_token, agent_run_recorder=recorder)

        async def _run_with_timeout():
            with billing.llm_call_scope():
                return await asyncio.wait_for(
                    wf.arun_detailed(variables=input_variables, services=services),
                    timeout=EXECUTION_TIMEOUT,
                )

        output, events = asyncio.run(_run_with_timeout())

        # Build duration map from events
        duration_map = {
            e.block_id: e.duration_ms for e in events if e.type in ("block_complete", "block_error")
        }

        # Persist result
        db.session.execute(
            text(f"""
                UPDATE "{AI_SCHEMA}".workflow_executions
                SET status = 'completed',
                    output = CAST(:output AS jsonb),
                    block_outputs = CAST(:block_outputs AS jsonb),
                    completed_at = :completed
                WHERE id = :id
            """),
            {
                "id": exec_id,
                "output": json.dumps(get_final_output(output, blocks_data)),
                "block_outputs": json.dumps(serialize_outputs(output)),
                "completed": datetime.now(UTC),
            },
        )
        db.session.commit()

        block_logs = build_block_logs(
            output,
            blocks_data,
            edges_data,
            duration_map,
            agent_run_ids_by_block=agent_run_ids_by_block,
        )
        if not persist_block_logs(exec_id, block_logs):
            logger.warning("Block logs failed to persist for execution %s", exec_id)

        # Billing: post the dispatch fee for the workflow run + one charge per
        # successful block via the billing port. Failures are bounded-loss;
        # never let a billing error fail the user-facing run.
        billing.charge(
            action="workflow_run",
            quantity=1,
            ref_type="workflow_run",
            ref_id=exec_id,
            idempotency_parts=(exec_id,),
            metadata={"workflow_id": workflow_id, "blocks": len(output)},
        )
        charge_workflow_blocks(
            execution_id=exec_id,
            block_outputs=output,
            blocks_data=blocks_data,
        )

        return jsonify(
            {
                "execution_id": exec_id,
                "status": "completed",
                "output": get_final_output(output, blocks_data),
                "block_outputs": serialize_outputs(output),
                "block_logs": redact_secret_values(block_logs),
            }
        )

    except TimeoutError:
        error_msg = f"Execution timed out after {EXECUTION_TIMEOUT}s"
        logger.error("Workflow %s timed out", workflow_id)
        db.session.execute(
            text(f"""
                UPDATE "{AI_SCHEMA}".workflow_executions
                SET status = 'failed', error = :error, completed_at = :completed
                WHERE id = :id
            """),
            {"id": exec_id, "error": error_msg, "completed": datetime.now(UTC)},
        )
        db.session.commit()
        return error_response(
            error_msg,
            ErrorCode.EXECUTION_TIMEOUT,
            504,
            execution_id=exec_id,
        )

    except Exception as e:
        logger.error("Workflow execution failed: %s", e, exc_info=True)
        db.session.execute(
            text(f"""
                UPDATE "{AI_SCHEMA}".workflow_executions
                SET status = 'failed', error = :error, completed_at = :completed
                WHERE id = :id
            """),
            {"id": exec_id, "error": str(e), "completed": datetime.now(UTC)},
        )
        db.session.commit()
        return error_response(
            str(e),
            ErrorCode.EXECUTION_FAILED,
            500,
            execution_id=exec_id,
        )
    finally:
        reset_run_id(_wf_run_id_token)


@workflows_bp.route("/<workflow_id>/execute/stream", methods=["POST"])
@require_service_role
@admit_run
@rate_limit_executions
def execute_workflow_stream(workflow_id: str):
    """Execute a workflow with streaming (SSE)."""
    data = request.get_json() or {}
    input_variables = data.get("variables", data.get("input", {}))

    # Pre-op balance check (free-tier hard cap) via the billing port.
    # Propagates 402/503 to the caller before any workflow side-effects so
    # callers don't get a half-run. The no-op adapter makes this inert in
    # OSS/unit-test/local-dev builds.
    _workflow_pre_check(workflow_id)

    from ..services.workflow_block_sealing import (
        StreamRedactor,
        redact_secret_values,
        reset_resolved_secrets,
    )

    reset_resolved_secrets()  # clear any prior run's resolved header secrets before this run
    wf = build_workflow_from_db(workflow_id)
    if wf is None:
        return error_response("Workflow not found", ErrorCode.WORKFLOW_NOT_FOUND, 404)

    # Load block metadata for log enrichment
    blocks_data = load_blocks(workflow_id)

    # Socket: refuse the approval + team-of-agents mix here too (see execute_workflow), so the
    # stream path cannot be used to start a run the other two paths would reject.
    if has_approval_block(blocks_data) and has_orchestration_block(blocks_data):
        return error_response(
            "A workflow with an approval block can't also contain a team-of-agents block yet. "
            "Remove one of them.",
            ErrorCode.VALIDATION_ERROR,
            400,
        )

    # Socket: a workflow with an approval step waits for a person, so it cannot stream in this
    # request. Create the run, hand it to the durable background task (the same one /execute uses),
    # and return a single SSE event with the execution id; the editor then polls the run's state and
    # answers through the approvals routes. Without this hand-over the approval block would run with
    # no decisions service and raise -- safe, but the run could never be answered.
    if has_approval_block(blocks_data):
        from ..tasks.workflow_approvals import run_workflow_with_approvals

        has_entry_ap = any(b["type"] in ("starter", "webhook") for b in blocks_data)
        exec_input_ap = input_variables if has_entry_ap else None
        exec_id_ap = str(uuid.uuid4())
        db.session.execute(
            text(f"""
                INSERT INTO "{AI_SCHEMA}".workflow_executions
                    (id, workflow_id, status, input, started_at)
                VALUES (:id, :wid, 'running', CAST(:input AS jsonb), :started)
            """),
            {
                "id": exec_id_ap,
                "wid": workflow_id,
                "input": json.dumps(exec_input_ap),
                "started": datetime.now(UTC),
            },
        )
        db.session.commit()
        initiator = _verified_initiator(data, workflow_id) or {"kind": "service"}
        run_workflow_with_approvals.delay(exec_id_ap, workflow_id, input_variables, initiator)
        payload = {
            "type": "awaiting_approval",
            "execution_id": exec_id_ap,
            "status": "running",
            "message": "This workflow needs an approval; it runs in the background.",
        }

        def _one_event():
            yield f"data: {json.dumps(payload)}\n\n"

        return Response(
            stream_with_context(_one_event()),
            mimetype="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    # Fail fast on any agent block whose model has neither a project BYOK key
    # nor a platform env key. Mirrors execute_workflow's pre-check so the SSE
    # stream never opens with a doomed model. Aborts 400 BEFORE entering the
    # generator so the error propagates as a normal HTTP response.
    for block in blocks_data:
        if block.get("type") != "agent":
            continue
        cfg = block.get("config") or {}
        block_model = cfg.get("model")
        if not block_model and cfg.get("agent_id"):
            agent_row = db.session.execute(
                text(f'SELECT model FROM "{AI_SCHEMA}".agents WHERE id = :id'),
                {"id": cfg["agent_id"]},
            ).fetchone()
            block_model = agent_row[0] if agent_row else None
        if block_model:
            check_model_available(block_model)

    # Only store input if a Starter block exists
    has_entry = any(b["type"] in ("starter", "webhook") for b in blocks_data)
    exec_input = input_variables if has_entry else None

    exec_id = str(uuid.uuid4())
    now = datetime.now(UTC)
    db.session.execute(
        text(f"""
            INSERT INTO "{AI_SCHEMA}".workflow_executions
                (id, workflow_id, status, input, started_at)
            VALUES (:id, :wid, 'running', CAST(:input AS jsonb), :started)
        """),
        {"id": exec_id, "wid": workflow_id, "input": json.dumps(exec_input), "started": now},
    )
    db.session.commit()

    auth_token = request.headers.get("Authorization", "").removeprefix("Bearer ").strip()
    edges_data = load_edges(workflow_id)

    recorder, agent_run_ids_by_block = make_agent_run_recorder(exec_id, log_context="stream")
    services = make_services(auth_token=auth_token, agent_run_recorder=recorder)

    async def _stream_events():
        """Pure async generator — yields (sse_string, event_data) tuples, no DB calls."""
        try:
            async with asyncio.timeout(STREAM_EXECUTION_TIMEOUT):
                chunk_redactors: dict = {}  # block_id -> StreamRedactor, for split-across-chunks
                with billing.llm_call_scope():
                    async for event in wf.astream(variables=input_variables, services=services):
                        payload = {
                            "type": event.type,
                            "block_id": event.block_id,
                            "block_type": event.block_type,
                        }
                        if event.type == "block_chunk":
                            # A streamed delta can split a value across two chunks, so redact through
                            # a per-block buffer that holds back a tail until it can see a whole value.
                            if isinstance(event.data, str):
                                r = chunk_redactors.get(event.block_id)
                                if r is None:
                                    r = chunk_redactors[event.block_id] = StreamRedactor()
                                payload["chunk"] = r.feed(event.data)
                            else:
                                payload["chunk"] = redact_secret_values(event.data)
                        elif event.type in ("block_complete", "block_error"):
                            # Flush any held chunk tail for this block before its terminal event, so
                            # the streamed text stays complete.
                            r = chunk_redactors.pop(event.block_id, None)
                            if r is not None:
                                tail = r.flush()
                                if tail:
                                    yield (
                                        "data: "
                                        + json.dumps(
                                            {
                                                "type": "block_chunk",
                                                "block_id": event.block_id,
                                                "block_type": event.block_type,
                                                "chunk": tail,
                                            }
                                        )
                                        + "\n\n",
                                        None,
                                    )
                            # Redact resolved header values out of the streamed block output too —
                            # the live stream bypasses serialize_outputs, which only the persisted
                            # copy goes through.
                            payload["data"] = redact_secret_values(event.data)
                            payload["duration_ms"] = event.duration_ms

                        yield f"data: {json.dumps(payload)}\n\n", payload

            # Final done event
            yield f"data: {json.dumps({'type': 'done', 'execution_id': exec_id})}\n\n", None

        except TimeoutError:
            error_msg = f"Execution timed out after {STREAM_EXECUTION_TIMEOUT}s"
            logger.error("Workflow stream %s timed out", workflow_id)
            yield (
                f"data: {json.dumps({'type': 'error', 'error': error_msg, 'error_code': ErrorCode.EXECUTION_TIMEOUT})}\n\n",
                {"type": "error", "error": error_msg},
            )

        except Exception as e:
            logger.error("Workflow stream failed: %s", e, exc_info=True)
            yield (
                f"data: {json.dumps({'type': 'error', 'error': str(e)})}\n\n",
                {"type": "error", "error": str(e)},
            )

    def _persist_execution_result(eid, block_outputs, error_msg, duration_map=None):
        """Persist execution result to DB (called on the Flask thread after streaming)."""
        try:
            if error_msg:
                db.session.execute(
                    text(f"""
                        UPDATE "{AI_SCHEMA}".workflow_executions
                        SET status = 'failed', error = :error, completed_at = :completed
                        WHERE id = :id
                    """),
                    {"id": eid, "error": error_msg, "completed": datetime.now(UTC)},
                )
            else:
                db.session.execute(
                    text(f"""
                        UPDATE "{AI_SCHEMA}".workflow_executions
                        SET status = 'completed',
                            output = CAST(:output AS jsonb),
                            block_outputs = CAST(:block_outputs AS jsonb),
                            completed_at = :completed
                        WHERE id = :id
                    """),
                    {
                        "id": eid,
                        "output": json.dumps(get_final_output(block_outputs, blocks_data)),
                        "block_outputs": json.dumps(serialize_outputs(block_outputs)),
                        "completed": datetime.now(UTC),
                    },
                )
            db.session.commit()

            # Build and persist block logs (including partial results on error)
            if block_outputs:
                dur_map = duration_map or {}
                block_logs = build_block_logs(
                    block_outputs,
                    blocks_data,
                    edges_data,
                    dur_map,
                    agent_run_ids_by_block=agent_run_ids_by_block,
                )
                if not persist_block_logs(eid, block_logs):
                    logger.warning("Block logs failed to persist for execution %s", eid)

            # Billing: only charge on success — failed/timeout runs don't pay
            # the dispatch fee, via the billing port.
            if not error_msg:
                billing.charge(
                    action="workflow_run",
                    quantity=1,
                    ref_type="workflow_run",
                    ref_id=eid,
                    idempotency_parts=(eid,),
                    metadata={"workflow_id": workflow_id, "blocks": len(block_outputs)},
                )
                charge_workflow_blocks(
                    execution_id=eid,
                    block_outputs=block_outputs,
                    blocks_data=blocks_data,
                )
        except Exception as persist_err:
            logger.error("Failed to persist execution result: %s", persist_err, exc_info=True)

    def _sync_stream():
        # Bind workflow exec_id as the billing run_id for the streaming run.
        # _stream_events runs inside the loop spawned below; asyncio inherits
        # the current Context into coroutines, so this binding flows down
        # into every inner agent run that doesn't re-bind its own run_id.
        _wf_stream_token = set_run_id(exec_id)
        loop = asyncio.new_event_loop()
        agen = _stream_events()
        block_outputs = {}
        duration_map: dict[str, float | None] = {}
        error_msg = None
        try:
            while True:
                try:
                    event_str, event_data = loop.run_until_complete(agen.__anext__())
                    if event_data and event_data.get("type") == "block_complete" or event_data and event_data.get("type") == "block_error":
                        block_outputs[event_data["block_id"]] = event_data.get("data")
                        duration_map[event_data["block_id"]] = event_data.get("duration_ms")
                    elif event_data and event_data.get("type") == "error":
                        error_msg = event_data.get("error")
                    yield event_str
                except StopAsyncIteration:
                    break
        except Exception as e:
            error_msg = str(e)
        finally:
            loop.run_until_complete(agen.aclose())
            loop.close()
            _persist_execution_result(exec_id, block_outputs, error_msg, duration_map)
            reset_run_id(_wf_stream_token)

    return Response(
        stream_with_context(_sync_stream()),
        mimetype="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


@workflows_bp.route("/<workflow_id>/executions", methods=["GET"])
@require_service_role
def list_executions(workflow_id: str):
    """List execution history for a workflow (lightweight — no block_outputs)."""
    try:
        limit = max(1, min(int(request.args.get("limit", 20)), 100))
    except ValueError:
        limit = 20

    rows = db.session.execute(
        text(f"""
            SELECT id, status, input, output, error,
                   started_at, completed_at, created_at
            FROM "{AI_SCHEMA}".workflow_executions
            WHERE workflow_id = :wid
            ORDER BY created_at DESC
            LIMIT :limit
        """),
        {"wid": workflow_id, "limit": limit},
    ).fetchall()

    executions = [
        {
            "id": str(r[0]),
            "status": r[1],
            "input": r[2],
            "output": r[3],
            "error": r[4],
            "started_at": r[5].isoformat() if r[5] else None,
            "completed_at": r[6].isoformat() if r[6] else None,
            "created_at": r[7].isoformat() if r[7] else None,
        }
        for r in rows
    ]

    return jsonify({"executions": executions})


@workflows_bp.route("/<workflow_id>/executions/<execution_id>/logs", methods=["GET"])
@require_service_role
def get_execution_logs(workflow_id: str, execution_id: str):
    """Get per-block execution logs for a specific workflow execution."""
    # Verify execution belongs to this workflow
    exists = db.session.execute(
        text(f"""
            SELECT 1 FROM "{AI_SCHEMA}".workflow_executions
            WHERE id = :eid AND workflow_id = :wid
        """),
        {"eid": execution_id, "wid": workflow_id},
    ).fetchone()
    if not exists:
        return jsonify({"error": "Execution not found"}), 404

    rows = db.session.execute(
        text(f"""
            SELECT block_id, block_type, block_name, status, duration_ms,
                   input, output, error, config_snapshot, execution_order,
                   agent_run_id
            FROM "{AI_SCHEMA}".workflow_block_logs
            WHERE execution_id = :eid
            ORDER BY execution_order
        """),
        {"eid": execution_id},
    ).fetchall()

    block_logs = [
        {
            "block_id": str(r[0]),
            "block_type": r[1],
            "block_name": r[2],
            "status": r[3],
            "duration_ms": r[4],
            "input": r[5],
            "output": r[6],
            "error": r[7],
            "config_snapshot": r[8],
            "execution_order": r[9],
            "agent_run_id": str(r[10]) if r[10] else None,
        }
        for r in rows
    ]

    return jsonify({"block_logs": block_logs})


# ---------------------------------------------------------------------------
# Approvals (Socket): a workflow with an approval block pauses mid-run until a
# person answers. These drive the waiting run: read its state, answer it, cancel
# it, and list what is pending for the dashboard.
# ---------------------------------------------------------------------------


def _pending_row(execution_id: str):
    return db.session.execute(
        text(f"""
            SELECT id, block_id, visit, summary, approvers, allow_self_approve, initiator, deadline
            FROM "{AI_SCHEMA}".workflow_approvals
            WHERE execution_id = :eid AND status = 'pending'
            ORDER BY created_at DESC LIMIT 1
        """),
        {"eid": execution_id},
    ).fetchone()


@workflows_bp.route("/<workflow_id>/executions/<execution_id>/state", methods=["GET"])
@require_service_role
def execution_state(workflow_id: str, execution_id: str):
    """Current state of a (possibly waiting) execution, with the pending approval if any."""
    row = db.session.execute(
        text(f"""
            SELECT status, output, block_outputs, error
            FROM "{AI_SCHEMA}".workflow_executions
            WHERE id = :eid AND workflow_id = :wid
        """),
        {"eid": execution_id, "wid": workflow_id},
    ).fetchone()
    if not row:
        return jsonify({"error": "Execution not found"}), 404

    # The stored block outputs can carry raw secrets from blocks that ran before the pause; the
    # dashboard only needs them to show progress, so hide secret-named fields the same way the
    # approver summary does. (The ai schema is closed to project SQL; this guards the /state read.)
    from ..services.workflow_approval_store import (
        get_run_state_envelope,
        redact_secrets,
        run_state_hash,
    )

    pending = None
    p = _pending_row(execution_id)
    if p:
        pending = {
            "approval_id": str(p[0]),
            "block_id": p[1],
            "visit": p[2],
            "summary": p[3],
            "approvers": p[4],
            "allow_self_approve": p[5],
            # How the run was started, so the approver can judge (and is not misled into approving
            # their own run). Only a member start names a person; a webhook/schedule/service start
            # has no human starter, which is said plainly.
            "started_by": _started_by(p[6]),
            "deadline": p[7].isoformat() if p[7] else None,
            # The dashboard binds this into the decision statement, tying the approval to the exact
            # frozen snapshot shown here; the run driver compares it before resuming.
            "snapshot_hash": run_state_hash(get_run_state_envelope(execution_id)),
        }

    return jsonify(
        {
            "execution_id": execution_id,
            "status": row[0],
            "output": redact_secrets(row[1]),
            "block_outputs": redact_secrets(row[2]),
            "error": row[3],
            "pending_approval": pending,
        }
    )


@workflows_bp.route(
    "/<workflow_id>/executions/<execution_id>/approvals/<approval_id>/decide", methods=["POST"]
)
@require_service_role
def decide_approval(workflow_id: str, execution_id: str, approval_id: str):
    """Approve or deny a waiting run. The decider and their CURRENT roles, and the decision itself,
    come ONLY from a statement signed by the dashboard's identity route — never from the request
    body — so a bare service-role caller cannot forge the approver. The right to answer is then
    checked against the stored rule, at the moment of the answer."""
    import json as _json

    from ..services.workflow_approval_store import (
        decide,
        get_run_state_envelope,
        is_authorized,
        run_state_hash,
        verify_decider_assertion,
    )

    data = request.get_json() or {}
    decider, signed_decision = verify_decider_assertion(
        data.get("assertion"),
        act="decide",
        approval_id=approval_id,
        execution_id=execution_id,
        workflow_id=workflow_id,
    )
    if decider is None:
        return error_response(signed_decision, "FORBIDDEN", 403)

    decision = (signed_decision or "").lower()
    if decision in ("approve", "approved"):
        status = "approved"
    elif decision in ("deny", "denied"):
        status = "denied"
    else:
        return error_response(
            "the signed statement must carry decision 'approve' or 'deny'",
            ErrorCode.VALIDATION_ERROR,
            400,
        )

    row = db.session.execute(
        text(f"""
            SELECT id, status, approvers, allow_self_approve, initiator
            FROM "{AI_SCHEMA}".workflow_approvals
            WHERE id = :aid AND execution_id = :eid AND workflow_id = :wid
        """),
        {"aid": approval_id, "eid": execution_id, "wid": workflow_id},
    ).fetchone()
    if not row:
        return jsonify({"error": "Approval not found"}), 404
    if row[1] != "pending":
        return jsonify({"error": "This approval was already answered", "status": row[1]}), 409

    initiator = row[4] or {}
    ok, why = is_authorized(row[2] or {}, bool(row[3]), initiator.get("user_id"), decider)
    if not ok:
        return error_response(why, "FORBIDDEN", 403)

    # The statement carries the hash of the snapshot the approver was shown. If the frozen snapshot
    # is no longer that one (it changed between opening the approval and answering), refuse so they
    # reopen and look again, rather than recording an answer to values they did not see.
    try:
        shown_snap = _json.loads((data.get("assertion") or {}).get("payload") or "{}").get("snap")
    except (TypeError, ValueError):
        shown_snap = None
    if shown_snap != run_state_hash(get_run_state_envelope(execution_id)):
        return jsonify(
            {"error": "This run changed since you opened it. Reopen the approval and check again."}
        ), 409

    decided_by = {"user_id": decider.user_id, "roles": list(decider.roles)}
    if not decide(approval_id, status, decided_by, data.get("reason"), data.get("assertion")):
        # Someone else answered (or it expired) between the read and the write.
        current = db.session.execute(
            text(f'SELECT status FROM "{AI_SCHEMA}".workflow_approvals WHERE id = :aid'),
            {"aid": approval_id},
        ).scalar()
        return jsonify({"error": "This approval was already answered", "status": current}), 409

    from ..tasks.workflow_approvals import resume_workflow

    resume_workflow.delay(execution_id)
    return jsonify({"execution_id": execution_id, "approval_id": approval_id, "status": status})


@workflows_bp.route("/<workflow_id>/executions/<execution_id>/cancel", methods=["POST"])
@require_service_role
def cancel_execution(workflow_id: str, execution_id: str):
    """Cancel a run that is waiting for an approval: the pending approval is void and it won't
    resume. Like decide, the acting member comes only from a dashboard-signed statement; the run's
    initiator or anyone allowed to approve it may cancel it."""
    from ..services.workflow_approval_store import (
        cancel_run,
        is_authorized,
        verify_decider_assertion,
    )

    data = request.get_json() or {}
    row = db.session.execute(
        text(f"""
            SELECT e.status, a.approvers, a.allow_self_approve, a.initiator
            FROM "{AI_SCHEMA}".workflow_executions e
            LEFT JOIN "{AI_SCHEMA}".workflow_approvals a
                ON a.execution_id = e.id AND a.status = 'pending'
            WHERE e.id = :eid AND e.workflow_id = :wid
        """),
        {"eid": execution_id, "wid": workflow_id},
    ).fetchone()
    if not row:
        return jsonify({"error": "Execution not found"}), 404
    if row[0] != "awaiting_approval":
        return (
            jsonify({"error": "Only a run awaiting approval can be cancelled", "status": row[0]}),
            409,
        )

    decider, _ = verify_decider_assertion(
        data.get("assertion"),
        act="cancel",
        approval_id=data.get("approval_id") or "",
        execution_id=execution_id,
        workflow_id=workflow_id,
    )
    if decider is None:
        return error_response(_, "FORBIDDEN", 403)

    initiator = row[3] or {}
    is_initiator = bool(initiator.get("user_id")) and decider.user_id == initiator.get("user_id")
    allowed, _why = is_authorized(row[1] or {}, bool(row[2]), initiator.get("user_id"), decider)
    if not (is_initiator or allowed):
        return error_response("You're not allowed to cancel this run.", "FORBIDDEN", 403)

    cancel_run(execution_id)
    return jsonify({"execution_id": execution_id, "status": "cancelled"})


@workflows_bp.route("/approvals/pending", methods=["GET"])
@require_service_role
def list_pending_approvals():
    """Every approval waiting for an answer, newest first — for the dashboard's approvals list."""
    rows = db.session.execute(
        text(f"""
            SELECT a.id, a.execution_id, a.workflow_id, w.name, a.block_id, a.summary,
                   a.approvers, a.allow_self_approve, a.initiator, a.deadline, a.created_at
            FROM "{AI_SCHEMA}".workflow_approvals a
            JOIN "{AI_SCHEMA}".workflows w ON w.id = a.workflow_id
            WHERE a.status = 'pending'
            ORDER BY a.created_at DESC
        """)
    ).fetchall()
    return jsonify(
        {
            "pending": [
                {
                    "approval_id": str(r[0]),
                    "execution_id": str(r[1]),
                    "workflow_id": str(r[2]),
                    "workflow_name": r[3],
                    "block_id": r[4],
                    "summary": r[5],
                    "approvers": r[6],
                    "allow_self_approve": r[7],
                    "initiator": r[8],
                    "deadline": r[9].isoformat() if r[9] else None,
                    "created_at": r[10].isoformat() if r[10] else None,
                }
                for r in rows
            ]
        }
    )
