"""Durable human-approval for workflows, without re-implementing the engine.

A workflow may hold an ``approval`` block: the run stops there and waits for a person to approve or
deny before the blocks after it run. Only a workflow that contains one uses this runner; every other
workflow keeps the library engine's own path untouched.

How it stays faithful to the engine: it does not re-walk the graph. It drives the library engine's
own event stream (``astream``). The engine decides order, branches, loops and splits exactly as
always. This runner only:

  * stops consuming the stream when the approval block is reached with no decision yet, so no block
    after it runs (the engine advances only as the stream is read);
  * on resume, rebuilds the same graph with every finished block's type swapped to ``socket_replay``,
    which returns that block's saved output from ``services`` instead of running it again — so a
    finished block, effectful or not, never runs twice; and
  * the approval block, once a decision exists, returns a ``route`` so the engine takes the matching
    "approve"/"deny" edge like any condition block.

A snapshot of the graph is taken when the run starts and holds no secret; keys and values are read
only when a block actually runs. The approver is shown the values as they will be used.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from agentic.workflow import Workflow
from agentic.workflow.block import BaseBlock, BlockInput, BlockOutput, BlockRegistry

logger = logging.getLogger(__name__)

APPROVAL_BLOCK_TYPE = "approval"
REPLAY_BLOCK_TYPE = "socket_replay"

# Keys the runner passes through the engine's ``services`` to its own two blocks.
SVC_REPLAY = "__socket_replay_outputs__"  # {block_id: saved output} for finished blocks
SVC_DECISIONS = "__socket_decisions__"  # {decision_key: "approve"|"deny"} for approval blocks

# Block types that change something outside the run. A finished one must never run twice; on resume
# it is replayed from its saved output. Anything not clearly read-only is treated as effectful.
SAFE_TYPES = frozenset(
    {APPROVAL_BLOCK_TYPE, REPLAY_BLOCK_TYPE, "condition", "split", "starter", "response"}
)


def is_effectful(block_type: str) -> bool:
    return block_type not in SAFE_TYPES


def decision_key(block_id: str, visit: int) -> str:
    """One approval per time the block is reached — a loop asks again, with the round number."""
    return f"{block_id}#{visit}"


class SocketReplayBlock(BaseBlock):
    """Returns a finished block's saved output; runs nothing. Used only on resume."""

    block_type = REPLAY_BLOCK_TYPE

    async def execute(self, block_input: BlockInput) -> BlockOutput:
        store = (block_input.services or {}).get(SVC_REPLAY, {})
        bid = self.config.get("__socket_block_id__")
        return BlockOutput(data=store.get(bid))


class ApprovalBlock(BaseBlock):
    """Stops the run for a human. With a decision in services, routes 'approve'/'deny'."""

    block_type = APPROVAL_BLOCK_TYPE

    async def execute(self, block_input: BlockInput) -> BlockOutput:
        services = block_input.services or {}
        bid = self.config.get("__socket_block_id__")
        visit = int(self.config.get("__socket_visit__", 1))
        # Fail closed: this block only does its job under the durable approval driver, which always
        # injects the decisions service (empty until a decision lands). Reached any other way -- a
        # plain execute, a stream, a webhook or a schedule that did not hand over to the driver --
        # there is nobody to record the pause or read an answer, so the run must STOP here rather
        # than treat "no answer" as output and carry on past an unanswered gate.
        if SVC_DECISIONS not in services:
            raise RuntimeError(
                "This workflow has an approval step, so it must run in the background where a "
                "person can answer it. It cannot run in this mode."
            )
        decisions = services.get(SVC_DECISIONS, {})
        decision = decisions.get(decision_key(bid, visit))
        if decision in ("approve", "deny"):
            route = "approve" if decision == "approve" else "deny"
            return BlockOutput(data={"route": route, "decision": decision})
        # No decision yet: the run must stop here. The driver sees this and suspends.
        return BlockOutput(data={"__socket_suspend__": True, "block_id": bid, "visit": visit})


def install() -> None:
    """Register Socket's approval and replay blocks. Call once at start, like the code block's."""
    BlockRegistry.register(APPROVAL_BLOCK_TYPE, ApprovalBlock)
    BlockRegistry.register(REPLAY_BLOCK_TYPE, SocketReplayBlock)


@dataclass
class RunResult:
    status: str  # "completed" | "suspended" | "needs_attention" | "failed"
    outputs: dict[str, Any] = field(default_factory=dict)
    suspended_at: str | None = None  # block_id of the approval block that stopped the run
    suspended_visit: int = 0
    attention_block: str | None = None  # a block that may have run but wasn't saved
    error: str | None = None


def _prepared_blocks(
    snapshot_blocks: list[dict], saved: dict[str, Any], visits: dict[str, int]
) -> list[dict]:
    """Swap every already-saved block to the replay type; tag approval blocks with their visit."""
    out = []
    for b in snapshot_blocks:
        bid = b["id"]
        nb = dict(b)
        cfg = dict(nb.get("config") or {})
        cfg["__socket_block_id__"] = bid
        if bid in saved:
            nb["type"] = REPLAY_BLOCK_TYPE
        elif b["type"] == APPROVAL_BLOCK_TYPE:
            cfg["__socket_visit__"] = visits.get(bid, 1)
        nb["config"] = cfg
        out.append(nb)
    return out


async def run_resumable(
    *,
    name: str,
    snapshot_blocks: list[dict],
    snapshot_edges: list[dict],
    variables: dict[str, Any],
    services: dict[str, Any],
    saved_outputs: dict[str, Any],
    decisions: dict[str, str],
    visits: dict[str, int] | None = None,
    on_started: Callable[[str], Awaitable[None]] | None = None,
    on_output: Callable[[str, Any], Awaitable[None]] | None = None,
) -> RunResult:
    """Run a workflow that contains approval blocks, stopping at an undecided one.

    ``saved_outputs`` are the outputs of blocks finished in earlier legs (empty on the first leg);
    those blocks are replayed, not re-run. ``decisions`` holds approve/deny by decision_key. The
    callbacks persist a "started" mark before an effectful block runs and its output after, so a
    crash between the two is caught on the next leg.
    """
    visits = dict(visits or {})
    saved = dict(saved_outputs)
    blocks = _prepared_blocks(snapshot_blocks, saved, visits)
    services = {**services, SVC_REPLAY: saved, SVC_DECISIONS: decisions}
    wf = Workflow.from_graph(name=name, blocks=blocks, edges=snapshot_edges, variables=variables)

    outputs: dict[str, Any] = dict(saved)
    pending_started: str | None = None
    type_by_id = {b["id"]: b["type"] for b in snapshot_blocks}

    async for event in wf.astream(variables=variables, services=services):
        if event.type == "block_start":
            bid = event.block_id
            if bid not in saved and is_effectful(type_by_id.get(bid, "")):
                # Mark that an effectful block is about to run, before it does.
                if on_started:
                    await on_started(bid)
                pending_started = bid
            continue

        if event.type == "block_complete":
            bid = event.block_id
            data = event.data
            if isinstance(data, dict) and data.get("__socket_suspend__"):
                # Reached an approval block with no decision: stop the run here.
                return RunResult(
                    status="suspended",
                    outputs=outputs,
                    suspended_at=bid,
                    suspended_visit=int(data.get("visit", 1)),
                )
            outputs[bid] = data
            if on_output:
                await on_output(bid, data)
            pending_started = None
            continue

        if event.type == "block_error":
            return RunResult(
                status="failed", outputs=outputs, error=str((event.data or {}).get("error"))
            )

    # If a crash earlier left an effectful block started but not saved, a later leg sees it as
    # neither saved nor replayable — surfaced by the caller comparing started-marks to saved.
    if pending_started is not None:
        return RunResult(status="needs_attention", outputs=outputs, attention_block=pending_started)
    return RunResult(status="completed", outputs=outputs)
