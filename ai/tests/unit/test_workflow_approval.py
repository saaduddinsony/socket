"""The approval runner: a run stops at an undecided approval block and resumes on a decision,
reusing the library engine so branches/routes behave exactly as normal."""

import asyncio

import pytest
from agentic.workflow.block import BaseBlock, BlockInput, BlockOutput, BlockRegistry

from agentic_project_service.services import workflow_approval as wa
from agentic_project_service.services.workflow_run_approval import detect_cycle


class ConstBlock(BaseBlock):
    """Test block: returns its config's value, and a count of how many times it actually ran."""

    block_type = "const"
    runs: dict = {}

    async def execute(self, block_input: BlockInput) -> BlockOutput:
        key = self.config.get("__socket_block_id__", "?")
        ConstBlock.runs[key] = ConstBlock.runs.get(key, 0) + 1
        return BlockOutput(data={"value": self.config.get("value")})


@pytest.fixture(autouse=True)
def register():
    wa.install()
    BlockRegistry.register("const", ConstBlock)
    ConstBlock.runs = {}
    yield


# const "start" (effectful) -> approval -> approve: "done_yes" ; deny: "done_no"
BLOCKS = [
    {"id": "start", "type": "const", "config": {"value": 1}},
    {"id": "gate", "type": "approval", "config": {"approvers": ["owner"]}},
    {"id": "done_yes", "type": "const", "config": {"value": "yes"}},
    {"id": "done_no", "type": "const", "config": {"value": "no"}},
]
EDGES = [
    {"source_block_id": "start", "target_block_id": "gate"},
    {"source_block_id": "gate", "target_block_id": "done_yes", "condition": "approve"},
    {"source_block_id": "gate", "target_block_id": "done_no", "condition": "deny"},
]


def run(**kw):
    return asyncio.run(
        wa.run_resumable(
            name="t",
            snapshot_blocks=BLOCKS,
            snapshot_edges=EDGES,
            variables={},
            services={},
            saved_outputs=kw.get("saved", {}),
            decisions=kw.get("decisions", {}),
        )
    )


def test_uninterrupted_autoapprove_equals_suspend_then_resume():
    # Uninterrupted: decision already present
    full = run(decisions={wa.decision_key("gate", 1): "approve"})
    assert full.status == "completed"
    assert full.outputs["done_yes"] == {"value": "yes"}
    assert "done_no" not in full.outputs

    # Suspend: no decision -> stops at the gate, nothing after it ran
    ConstBlock.runs = {}
    susp = run(decisions={})
    assert susp.status == "suspended"
    assert susp.suspended_at == "gate" and susp.suspended_visit == 1
    assert "done_yes" not in susp.outputs and "done_no" not in susp.outputs
    assert ConstBlock.runs.get("done_yes", 0) == 0  # the action after the gate did NOT run

    # Resume with approve: finished blocks replay, gate routes, downstream runs fresh
    ConstBlock.runs = {}
    res = run(saved=susp.outputs, decisions={wa.decision_key("gate", 1): "approve"})
    assert res.status == "completed"
    assert res.outputs["done_yes"] == {"value": "yes"}
    assert ConstBlock.runs.get("start", 0) == 0  # start was replayed, not re-run
    assert ConstBlock.runs.get("done_yes", 0) == 1
    # Same final result as the uninterrupted run
    assert res.outputs["done_yes"] == full.outputs["done_yes"]


def test_deny_takes_the_no_edge():
    susp = run(decisions={})
    res = run(saved=susp.outputs, decisions={wa.decision_key("gate", 1): "deny"})
    assert res.status == "completed"
    assert res.outputs["done_no"] == {"value": "no"}
    assert "done_yes" not in res.outputs


def test_a_finished_block_is_not_re_run_on_resume():
    susp = run(decisions={})
    assert susp.outputs["start"] == {"value": 1}
    ConstBlock.runs = {}
    run(saved=susp.outputs, decisions={wa.decision_key("gate", 1): "approve"})
    assert "start" not in ConstBlock.runs  # replayed from saved output


# --- Fidelity case 1: a branch running beside the approval ---
# start -> gate(approval) -> after ; start -> sib (a separate branch).
# The engine runs one block at a time, so nothing is ever mid-run when the stop happens:
# the sibling either finished and was saved before the gate, or had not started. Either way it
# runs exactly once across suspend+resume and is never cut off and repeated.
PAR_BLOCKS = [
    {"id": "start", "type": "const", "config": {"value": 1}},
    {"id": "gate", "type": "approval", "config": {}},
    {"id": "sib", "type": "const", "config": {"value": "sibling"}},
    {"id": "after", "type": "const", "config": {"value": "after"}},
]
PAR_EDGES = [
    {"source_block_id": "start", "target_block_id": "gate"},
    {"source_block_id": "start", "target_block_id": "sib"},
    {"source_block_id": "gate", "target_block_id": "after", "condition": "approve"},
]


def run_par(**kw):
    return asyncio.run(
        wa.run_resumable(
            name="par",
            snapshot_blocks=PAR_BLOCKS,
            snapshot_edges=PAR_EDGES,
            variables={},
            services={},
            saved_outputs=kw.get("saved", {}),
            decisions=kw.get("decisions", {}),
        )
    )


def test_a_branch_beside_the_approval_runs_exactly_once():
    full = run_par(decisions={wa.decision_key("gate", 1): "approve"})
    assert full.status == "completed"
    assert full.outputs["sib"] == {"value": "sibling"}
    assert full.outputs["after"] == {"value": "after"}

    # suspend, then resume; count sib executions across both legs
    ConstBlock.runs = {}
    susp = run_par(decisions={})
    first_leg_sib = ConstBlock.runs.get("sib", 0)
    assert susp.status == "suspended" and susp.suspended_at == "gate"

    ConstBlock.runs = {}
    res = run_par(saved=susp.outputs, decisions={wa.decision_key("gate", 1): "approve"})
    resume_leg_sib = ConstBlock.runs.get("sib", 0)
    assert res.status == "completed"
    # exactly once in total, never cut off and repeated
    assert first_leg_sib + resume_leg_sib == 1
    assert res.outputs["sib"] == {"value": "sibling"} == full.outputs["sib"]
    assert res.outputs["after"] == {"value": "after"}


# --- Fidelity case 2 (adapted): the engine is a strict DAG, so there are no loops to replay. ---
# A cyclic graph cannot run; it must be refused rather than loop. Today the engine raises on the
# cycle; the save-time editor check will turn that into a clear message (built with the endpoint).
def test_a_cyclic_graph_is_refused_not_looped():
    cyc_blocks = [
        {"id": "a", "type": "const", "config": {"value": 1}},
        {"id": "b", "type": "const", "config": {"value": 2}},
    ]
    cyc_edges = [
        {"source_block_id": "a", "target_block_id": "b"},
        {"source_block_id": "b", "target_block_id": "a"},
    ]
    with pytest.raises(ValueError, match="cycle"):
        asyncio.run(
            wa.run_resumable(
                name="cyc",
                snapshot_blocks=cyc_blocks,
                snapshot_edges=cyc_edges,
                variables={},
                services={},
                saved_outputs={},
                decisions={},
            )
        )


# --- save-time cyclic-graph refusal (the engine is a strict DAG) -----------


def test_detect_cycle_passes_a_dag_and_catches_a_loop():
    dag = [{"source": "a", "target": "b"}, {"source": "b", "target": "c"}]
    assert detect_cycle({"a", "b", "c"}, dag) is False
    # a diamond (parallel branches that rejoin) is still a DAG
    diamond = [
        {"source": "s", "target": "x"}, {"source": "s", "target": "y"},
        {"source": "x", "target": "j"}, {"source": "y", "target": "j"},
    ]
    assert detect_cycle({"s", "x", "y", "j"}, diamond) is False
    # a back edge and a self-loop are cycles
    assert detect_cycle({"a", "b"}, [{"source": "a", "target": "b"}, {"source": "b", "target": "a"}])
    assert detect_cycle({"a"}, [{"source": "a", "target": "a"}])
