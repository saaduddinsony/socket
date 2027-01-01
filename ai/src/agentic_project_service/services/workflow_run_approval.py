"""Run a workflow that contains an approval block, with durable stop-and-resume.

Ties the resumable runner (``workflow_approval``) to the durable store (``workflow_approval_store``):
snapshot the graph at the start, checkpoint each finished block, and when an approval block is
reached with no decision, record a pending approval (with a summary the approver can read) and
stop. A later call resumes from the saved checkpoint once the decision is in.

Identity and roles live in the dashboard, which authorises the answer; this layer only records the
decision (first-answer-wins) and continues the run.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any

from agentic.workflow.variable_resolver import resolve_value

from . import workflow_approval as wa
from . import workflow_approval_store as store

logger = logging.getLogger(__name__)

DEFAULT_DEADLINE_HOURS = 24


def has_approval_block(blocks: list[dict]) -> bool:
    return any(b.get("type") == wa.APPROVAL_BLOCK_TYPE for b in blocks)


def has_orchestration_block(blocks: list[dict]) -> bool:
    return any(b.get("type") == "orchestration" for b in blocks)


def _as_str_list(value: Any) -> list[str]:
    """A flat list of role/user strings from however the editor widget stored it.

    The approvers config can arrive as a list of strings, a comma/newline string, or a list of
    one-key rows (a table widget: ``[{"Role": "owner"}]``). Normalise all three to ``["owner", ...]``
    so who-may-approve is a plain set of strings whatever widget the editor uses; unknown shapes
    yield an empty list (fail closed -- nobody is granted by a shape we can't read)."""
    if value is None:
        return []
    if isinstance(value, str):
        return [part.strip() for part in value.replace("\n", ",").split(",") if part.strip()]
    if isinstance(value, list):
        out: list[str] = []
        for item in value:
            if isinstance(item, str) and item.strip():
                out.append(item.strip())
            elif isinstance(item, dict):
                for v in item.values():
                    if isinstance(v, str) and v.strip():
                        out.append(v.strip())
                        break
        return out
    return []


class ApprovalEdgeError(ValueError):
    """An approval block's outgoing edge carries a label that is neither approve nor deny."""


def _edge_ends(e: dict) -> tuple[str | None, str | None]:
    """(source, target) from an edge in either shape (save payload or DB/engine)."""
    return (e.get("source") or e.get("source_block_id"), e.get("target") or e.get("target_block_id"))


def find_approval_bypass(blocks: list[dict], edges: list[dict]) -> str | None:
    """A block downstream of an approval gate that is ALSO reachable without passing the gate.

    The engine runs a block as soon as ANY one of its incoming edges is satisfied. So if a step sits
    after an approval block AND can also be reached by another path (e.g. a second edge straight from
    the starter, or any branch that does not go through the gate), that other path runs the step with
    no approval -- the gate is bypassed. Returns the id of the first such block, or None if the graph
    has no bypass. Accepts edges in either shape.

    For each approval block A: take the blocks reachable FROM A (what the gate is meant to guard),
    remove A from the graph, and see what is still reachable from the entry blocks (those with no
    incoming edge). Any block that is both guarded by A and reachable without A is a bypass.
    """
    approval_ids = {b["id"] for b in blocks if b.get("type") == wa.APPROVAL_BLOCK_TYPE}
    if not approval_ids:
        return None
    block_ids = {b["id"] for b in blocks}
    succ: dict[str, list[str]] = {bid: [] for bid in block_ids}
    indeg: dict[str, int] = dict.fromkeys(block_ids, 0)
    for e in edges:
        s, t = _edge_ends(e)
        if s in block_ids and t in block_ids:
            succ[s].append(t)
            indeg[t] += 1

    def _reach(starts: set[str], skip: str | None) -> set[str]:
        seen: set[str] = set()
        stack = [s for s in starts if s != skip]
        while stack:
            n = stack.pop()
            if n in seen or n == skip:
                continue
            seen.add(n)
            stack.extend(succ.get(n, []))
        return seen

    entries = {bid for bid in block_ids if indeg[bid] == 0}
    for a in approval_ids:
        guarded = _reach(set(succ.get(a, [])), skip=None)  # blocks the gate is meant to protect
        reachable_without_a = _reach(entries, skip=a)
        bypassed = guarded & reachable_without_a
        if bypassed:
            return sorted(bypassed)[0]
    return None


def gate_approval_edges(blocks: list[dict], engine_edges: list[dict]) -> list[dict]:
    """Fail closed on an approval block's outgoing edges (engine shape, mutated in place).

    The engine follows an edge with no condition whenever its source produced ANY output. An
    approval block produces output on every visit: the suspend sentinel when nobody has answered,
    and a deny route after a denial. So an UNLABELLED edge from an approval block would run its
    next block on no-answer and after Deny -- the step would go ahead without approval.

    Here every outgoing edge of an approval block is forced to carry a decision label: a bare edge
    becomes the "approve" edge (or "deny" when its handle says so), and any other label is refused.
    The engine then runs the next block only when the block's route matches -- i.e. only on the
    decision that labels the edge.
    """
    approval_ids = {b["id"] for b in blocks if b.get("type") == wa.APPROVAL_BLOCK_TYPE}
    if not approval_ids:
        return engine_edges
    for e in engine_edges:
        if e.get("source_block_id") not in approval_ids:
            continue
        cond = e.get("condition")
        if cond in (None, ""):
            handle = str(e.get("source_handle") or "").lower()
            cond = handle if handle in ("approve", "deny") else "approve"
        if cond not in ("approve", "deny"):
            raise ApprovalEdgeError(
                "An edge leaving an approval step must be labelled 'approve' or 'deny', "
                f"not {cond!r}."
            )
        e["condition"] = cond
    return engine_edges


def _downstream_on_approve(edges: list[dict], approval_id: str) -> list[str]:
    """Block ids one hop down the approval block's 'approve' edge."""
    return [
        e["target_block_id"]
        for e in edges
        if e["source_block_id"] == approval_id and (e.get("condition") in (None, "approve"))
    ]


def build_summary(
    snapshot_blocks: list[dict],
    snapshot_edges: list[dict],
    outputs_so_far: dict[str, Any],
    approval_id: str,
) -> dict:
    """What the approver sees: the next blocks on the approve path, with their values filled in
    from what has run, secrets hidden, and a note where a value can only be known once the run goes
    on (it depends on a block that has not run yet)."""
    by_id = {b["id"]: b for b in snapshot_blocks}
    steps = []
    for bid in _downstream_on_approve(snapshot_edges, approval_id):
        b = by_id.get(bid)
        if not b:
            continue
        resolved = resolve_value(dict(b.get("config") or {}), outputs_so_far)
        # A value drawn from a block that has not run yet still reads as an unresolved "<...>" ref;
        # the approver is told that field is known only once the run goes on, not shown a template.
        later = [k for k, v in resolved.items() if isinstance(v, str) and "<" in v and ">" in v]
        shown = {k: v for k, v in resolved.items() if k not in later}
        step = {
            "block_id": bid,
            "type": b.get("type"),
            "name": b.get("name") or bid,
            "values": store.redact_secrets(shown),
        }
        if later:
            step["determined_later"] = sorted(later)
        steps.append(step)
    return {"will_run": steps}


def _decisions_for(execution_id: str) -> dict[str, str]:
    """Approve/deny per approval block from the store: approved->approve; denied/expired->deny."""
    from sqlalchemy import text

    from ..db import AI_SCHEMA, db

    rows = db.session.execute(
        text(
            f'SELECT block_id, visit, status FROM "{AI_SCHEMA}".workflow_approvals '
            "WHERE execution_id = :e AND status IN ('approved','denied','expired')"
        ),
        {"e": execution_id},
    ).fetchall()
    out: dict[str, str] = {}
    for block_id, visit, status in rows:
        out[wa.decision_key(block_id, int(visit))] = "approve" if status == "approved" else "deny"
    return out


async def drive(
    *,
    execution_id: str,
    workflow_id: str,
    snapshot_blocks: list[dict],
    snapshot_edges: list[dict],
    variables: dict,
    services: dict,
    initiator: dict | None,
    approvers_for: Callable[[str], dict] | None = None,
) -> wa.RunResult:
    """Run (or resume) the workflow to completion or the next approval, persisting as it goes."""
    state = store.get_run_state(execution_id) or {}
    saved = dict(state.get("saved_outputs") or {})
    visits = dict(state.get("visits") or {})
    started = set(state.get("started") or [])

    # A block marked started but never saved means a crash mid-effect: don't repeat it.
    stranded = [b for b in started if b not in saved]
    if stranded:
        return wa.RunResult(status="needs_attention", attention_block=stranded[0])

    async def on_started(bid: str):
        started.add(bid)
        _persist(
            execution_id, workflow_id, snapshot_blocks, snapshot_edges, variables, saved, visits,
            started,
        )

    async def on_output(bid: str, data):
        saved[bid] = data
        started.discard(bid)
        _persist(
            execution_id, workflow_id, snapshot_blocks, snapshot_edges, variables, saved, visits,
            started,
        )

    result = await wa.run_resumable(
        name=workflow_id,
        snapshot_blocks=snapshot_blocks,
        snapshot_edges=snapshot_edges,
        variables=variables,
        services=services,
        saved_outputs=saved,
        decisions=_decisions_for(execution_id),
        visits=visits,
        on_started=on_started,
        on_output=on_output,
    )

    if result.status == "suspended":
        bid = result.suspended_at
        visits[bid] = result.suspended_visit
        _persist(
            execution_id,
            workflow_id,
            snapshot_blocks,
            snapshot_edges,
            variables,
            saved,
            visits,
            started,
            pause=(bid, result.suspended_visit),
        )
        block_cfg = next((b.get("config") or {} for b in snapshot_blocks if b["id"] == bid), {})
        approvers = (approvers_for(bid) if approvers_for else None) or {
            "roles": _as_str_list(block_cfg.get("approvers_roles")),
            "users": _as_str_list(block_cfg.get("approvers_users")),
        }
        hours = block_cfg.get("deadline_hours", DEFAULT_DEADLINE_HOURS)
        store.record_pending(
            execution_id=execution_id,
            workflow_id=workflow_id,
            block_id=bid,
            visit=result.suspended_visit,
            approvers=approvers,
            allow_self_approve=bool(block_cfg.get("allow_self_approve", False)),
            initiator=initiator,
            summary=build_summary(snapshot_blocks, snapshot_edges, saved, bid),
            deadline=datetime.now(UTC) + timedelta(hours=hours),
        )
    return result


def _persist(execution_id, workflow_id, blocks, edges, variables, saved, visits, started, pause=None):
    # bind the run's identity (and the pause, when stopping) into the signed snapshot, so another
    # run's validly-signed snapshot copied onto this execution is refused on resume.
    bind = {"execution_id": str(execution_id), "workflow_id": str(workflow_id)}
    if pause is not None:
        bind["block_id"], bind["visit"] = str(pause[0]), pause[1]
    store.save_run_state(
        execution_id,
        {
            "snapshot": {"blocks": blocks, "edges": edges},
            # The run's input variables are frozen into the SIGNED snapshot at the first save and
            # read only from here afterwards, never again from ai.workflow_executions.input (which
            # the SQL editor can change after the approval). An amount or recipient in the input
            # therefore cannot be altered between the approval and the run going on.
            "variables": variables,
            "saved_outputs": saved,
            "visits": visits,
            "started": sorted(started),
            "bind": bind,
        },
    )


def detect_cycle(node_ids, edges) -> bool:
    """True if the directed graph has a cycle. The workflow engine is a strict DAG (no loops): a
    cyclic graph is refused at save with a clear message instead of failing mid-run. Accepts edges
    keyed either source/target (the save payload) or source_block_id/target_block_id (the DB rows).
    """
    from collections import defaultdict, deque

    ids = set(node_ids)
    adj: dict = defaultdict(list)
    indeg = dict.fromkeys(ids, 0)
    for e in edges:
        s = e.get("source") or e.get("source_block_id")
        t = e.get("target") or e.get("target_block_id")
        if s in ids and t in ids:
            adj[s].append(t)
            indeg[t] += 1
    queue = deque([n for n in ids if indeg[n] == 0])
    seen = 0
    while queue:
        n = queue.popleft()
        seen += 1
        for m in adj[n]:
            indeg[m] -= 1
            if indeg[m] == 0:
                queue.append(m)
    return seen != len(ids)
