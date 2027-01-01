"""Background run and resume for workflows that contain an approval block.

An approval workflow cannot run inside the HTTP request: it may stop for hours waiting for a person.
So the execute route enqueues ``run_workflow_with_approvals`` and returns at once; the task drives
the run to the first undecided approval (which records a pending row and flips the execution to
``awaiting_approval``) or to the end. When someone answers, the approve/deny route enqueues
``resume_workflow``, which continues from the frozen snapshot in ``run_state``. A self-rescheduling
sweep turns overdue approvals into denials and resumes those runs.

Background runs use ``SERVICE_ROLE_KEY``, the same as scheduled runs; no user token lives in the
broker.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
from datetime import UTC, datetime

from sqlalchemy import text

from ..celery import celery_app
from ..db import AI_SCHEMA, db
from ..services import billing_port
from ..services import workflow_approval_store as store
from ..services import workflow_run_approval as runner

logger = logging.getLogger(__name__)

EXECUTION_TIMEOUT = int(os.getenv("WORKFLOW_APPROVAL_EXEC_TIMEOUT") or 600)
SWEEP_INTERVAL = int(os.getenv("WORKFLOW_APPROVAL_SWEEP_INTERVAL") or 60)


def _run_leg(execution_id, workflow_id, blocks, edges, variables, initiator):
    """One leg of a run (start or resume): drive to the next approval or the end, then persist."""
    from ..routes._workflow_helpers import (
        get_final_output,
        make_agent_run_recorder,
        make_services,
        serialize_outputs,
    )
    from ..services import billing_port as billing

    # Heartbeat at the start of the leg, so a leg that froze a snapshot then died is visible to the
    # sweep even before its first checkpoint. Each checkpoint (save_run_state) refreshes it.
    db.session.execute(
        text(f'UPDATE "{AI_SCHEMA}".workflow_executions SET last_progress_at = NOW() WHERE id = :id'),
        {"id": execution_id},
    )
    db.session.commit()

    recorder, _ids = make_agent_run_recorder(execution_id, log_context="approval")
    services = make_services(
        auth_token=os.getenv("SERVICE_ROLE_KEY", ""), agent_run_recorder=recorder
    )

    async def _drive():
        return await asyncio.wait_for(
            runner.drive(
                execution_id=execution_id,
                workflow_id=workflow_id,
                snapshot_blocks=blocks,
                snapshot_edges=edges,
                variables=variables or {},
                services=services,
                initiator=initiator,
            ),
            timeout=EXECUTION_TIMEOUT,
        )

    try:
        with billing.llm_call_scope():
            result = asyncio.run(_drive())
    except TimeoutError:
        _fail(execution_id, f"Execution timed out after {EXECUTION_TIMEOUT}s")
        return
    except Exception as e:  # bounded: record the failure, never crash the worker
        logger.exception("Approval workflow %s failed", workflow_id)
        _fail(execution_id, str(e))
        return

    if result.status == "completed":
        db.session.execute(
            text(f"""
                UPDATE "{AI_SCHEMA}".workflow_executions
                SET status = 'completed', output = CAST(:out AS jsonb),
                    block_outputs = CAST(:bo AS jsonb), completed_at = :done
                WHERE id = :id
            """),
            {
                "id": execution_id,
                "out": json.dumps(get_final_output(result.outputs, blocks)),
                "bo": json.dumps(serialize_outputs(result.outputs)),
                "done": datetime.now(UTC),
            },
        )
        db.session.commit()
    elif result.status == "needs_attention":
        _fail(execution_id, f"Run needs attention: block '{result.attention_block}' is stranded")
    elif result.status == "failed":
        _fail(execution_id, result.error or "Workflow failed")
    # suspended: drive() already recorded the pending approval and set awaiting_approval.


def _fail(execution_id, message):
    # Only a run still in flight can be failed. A run a person cancelled, or one already finished,
    # keeps its outcome -- a late failure (e.g. from a lost resume the sweep re-drove) must not turn
    # a 'cancelled' or 'completed' run into 'failed'.
    db.session.execute(
        text(f"""
            UPDATE "{AI_SCHEMA}".workflow_executions
            SET status = 'failed', error = :err, completed_at = :done
            WHERE id = :id AND status IN ('pending','running','awaiting_approval')
        """),
        {"id": execution_id, "err": message, "done": datetime.now(UTC)},
    )
    db.session.commit()


@celery_app.task(name="workflow_approvals.run", ignore_result=True, max_retries=0)
@billing_port.task_context  # a leg may invoke LLMs (chargeable)
def run_workflow_with_approvals(execution_id, workflow_id, input_variables, initiator=None):
    """First leg: snapshot the RESOLVED graph and drive to the first approval or the end.

    ``resolve_blocks`` (the same resolver the normal path uses) bakes each agent
    block's model, system prompt and knowledge-base ids into its config before
    the graph is frozen, so when a leg suspends at an approval the signed
    snapshot carries the definitions that were in force at approval time. The
    resume leg runs from that snapshot, so changing an ``ai.agents`` row after
    approval cannot change what an approved run does. A referenced agent or
    orchestration that no longer exists raises here; the leg's bounded
    except-handler records it as a failed run with a plain message.
    """
    from ..routes._workflow_helpers import engine_edges_for_run, load_edges, resolve_blocks
    from ..services.workflow_run_approval import (
        detect_cycle,
        find_approval_bypass,
        has_approval_block,
        has_orchestration_block,
    )

    try:
        blocks = resolve_blocks(workflow_id)
        # Engine-shape edges (from_graph needs source_block_id), with the approval block's edges
        # gated so an unlabelled one cannot carry the run past an unanswered or denied step. The
        # snapshot frozen from these edges is what every later resume leg runs from.
        edges = engine_edges_for_run(workflow_id, blocks)
    except Exception as e:  # missing agent/orchestration, or a bad approval edge: stop with a message
        logger.exception("Resolving workflow %s for approval run failed", workflow_id)
        _fail(execution_id, str(e))
        return

    # Re-check the graph shape HERE, before the snapshot is frozen -- save-time validation is skipped
    # by a graph written through SQL, a restore, a branch or a Copilot edit, so a run must not start
    # from an unsafe shape. (The edge gate above already ran; these are the other save-time guards.)
    if has_approval_block(blocks):
        ui_edges = load_edges(workflow_id)
        bypass = find_approval_bypass(blocks, ui_edges)
        if bypass is not None:
            _fail(execution_id, "A step after an approval can be reached without it, so the run was stopped.")
            return
        if detect_cycle({b["id"] for b in blocks}, ui_edges):
            _fail(execution_id, "This workflow has a loop, so it can't run with an approval step.")
            return
        if has_orchestration_block(blocks):
            _fail(execution_id, "A workflow can't mix an approval step with a team-of-agents block yet.")
            return

    _run_leg(
        execution_id,
        workflow_id,
        blocks,
        edges,
        input_variables,
        initiator,
    )


@celery_app.task(name="workflow_approvals.resume", ignore_result=True, max_retries=0)
@billing_port.task_context  # resuming drives more blocks, which may invoke LLMs (chargeable)
def resume_workflow(execution_id):
    """A decision landed (or a deadline passed): resume from the frozen snapshot in run_state."""
    row = db.session.execute(
        text(f'SELECT workflow_id FROM "{AI_SCHEMA}".workflow_executions WHERE id = :id'),
        {"id": execution_id},
    ).fetchone()
    if not row:
        return
    workflow_id = str(row[0])
    # Verify the frozen snapshot before trusting it: a hand-edited run_state (the SQL editor runs as
    # a superuser) carries no valid signature, and a snapshot copied from another run names a
    # different execution in its signed bind, so both are refused before anything resumes.
    envelope = store.get_run_state_envelope(execution_id)
    if not store.verify_run_state(envelope, execution_id=execution_id, workflow_id=workflow_id):
        logger.warning("run_state for %s failed verification; refusing to resume", execution_id)
        _fail(execution_id, "This run's saved state could not be verified, so it was stopped.")
        return
    # The approval must carry a signed statement tied to THIS snapshot (the one the approver saw).
    # A status flipped to 'approved' by hand, or a snapshot swapped for another run's / an older one,
    # fails this check.
    if not store.approved_decisions_valid(execution_id, store.run_state_hash(envelope)):
        logger.warning("approval for %s failed statement check; refusing to resume", execution_id)
        _fail(execution_id, "This run's approval could not be verified, so it was stopped.")
        return
    state = store.get_run_state(execution_id) or {}
    snap = state.get("snapshot") or {}
    blocks, edges = snap.get("blocks"), snap.get("edges")
    # Input variables come from the verified snapshot, NOT ai.workflow_executions.input (which the
    # SQL editor can change after the approval): the run goes on with exactly what was approved.
    variables = state.get("variables") or {}
    if not blocks:
        logger.warning("No run_state snapshot for execution %s; cannot resume", execution_id)
        return
    # Resuming clears awaiting_approval so the next leg's record_pending (if it stops again) sticks.
    # Celery delivers at least once, so two resume tasks for the same run can race; only the one
    # whose UPDATE actually flips awaiting_approval -> running proceeds. The loser touched no row
    # and returns, so a duplicate task never starts a second leg concurrently.
    claimed = db.session.execute(
        text(
            f"UPDATE \"{AI_SCHEMA}\".workflow_executions SET status = 'running', "
            "last_progress_at = NOW() "
            "WHERE id = :id AND status = 'awaiting_approval'"
        ),
        {"id": execution_id},
    )
    db.session.commit()
    if claimed.rowcount == 0:
        logger.info("Resume for %s found no awaiting run to claim; skipping", execution_id)
        return
    _run_leg(execution_id, workflow_id, blocks, edges, variables, state.get("initiator"))


# A claimed leg can't outlive this without the worker being dead (a leg caps itself at the leg
# timeout and fails itself), so a 'running' run with no progress for this long is being rescued.
STALE_RUNNING_SECONDS = EXECUTION_TIMEOUT + 120
SWEEP_LOCK_KEY = "workflow_approval_sweep_lock"
# Held as a lease just under one interval and NOT released at the end, so exactly one chain works
# per interval: a duplicate chain (from another worker start, or one that outlived a restart in the
# queue) finds the lock held and dies without re-enqueuing, while the holder's own next run fires
# after the lease has lapsed and re-acquires. Slightly under the interval so the lease reliably
# lapses before that next run, and the surviving chain never deadlocks itself.
SWEEP_LOCK_TTL = max(SWEEP_INTERVAL - 5, 30)


def _sweep_redis():
    import redis

    broker_url = os.getenv("CELERY_BROKER_URL", "redis://redis:6379/0")
    project_ref = os.getenv("PROJECT_REF", "default")
    return redis.from_url(broker_url), f"{project_ref}:{SWEEP_LOCK_KEY}"


@celery_app.task(name="workflow_approvals.sweep_deadlines", ignore_result=True, max_retries=0)
@billing_port.no_billing_context  # only moves rows between states and enqueues resumes
def sweep_approval_deadlines(seeded=False):
    """Deadline + rescue sweep, then re-enqueue ONE chain.

    Each worker start seeds a chain, and a chain survives a restart in the broker queue, so several
    can end up running. A Redis lease (the scheduler's pattern) lets only one chain do the work and
    re-enqueue; a duplicate that finds the lease held returns WITHOUT re-enqueuing, so the chains
    collapse back to one. The lease's TTL means a crashed holder does not wedge the sweep forever.

    ``seeded`` marks the one sweep a worker fires on startup. If a worker is killed mid-sweep its
    message is lost but its lease lingers, and a worker that restarts sooner would find the lease
    held and die -- with no beat in the project stack, no sweep would run until the NEXT restart.
    So a seeded sweep that finds the lease held does not just die: it re-arms itself ONCE, past the
    lease's lifetime, as a normal (un-seeded) chain. That retry re-acquires if the lease has lapsed
    (the holder was dead), or dies if a live chain still holds it -- so it can't loop or multiply.
    """
    try:
        r, lock_key = _sweep_redis()
    except Exception:
        r, lock_key = None, None
    if r is not None:
        try:
            if not r.set(lock_key, "1", nx=True, ex=SWEEP_LOCK_TTL):
                logger.debug("Approval sweep lease held; skipping this chain")
                if seeded:
                    # Re-arm once, after the lease must have lapsed, so a killed holder can't stop
                    # the sweep until the next restart. Un-seeded, so this retry can't re-arm again.
                    sweep_approval_deadlines.apply_async(
                        countdown=SWEEP_INTERVAL, kwargs={"seeded": False}
                    )
                return  # a duplicate chain: do not work and do not re-enqueue, so it dies out
        except Exception:
            r = None  # Redis unreachable: run once without the lock rather than stop sweeping

    try:
        # 1. Overdue pending approvals become denials; resume drives them down the deny path.
        expired = store.expire_due()
        for row in expired:
            resume_workflow.delay(str(row["execution_id"]))
        # 2. Answered but still waiting: a decision (or an expiry) landed but its resume was lost.
        for eid in store.runs_to_resume_after_answer():
            resume_workflow.delay(eid)
        # 3. Stuck 'running' with no heartbeat: the worker died after claiming. End as needs-
        #    attention -- never re-drive, since an effectful block in that leg may have half-run.
        for eid in store.stale_running_runs(STALE_RUNNING_SECONDS):
            _fail(eid, "This run stopped unexpectedly and needs attention; it was not retried.")
        if expired:
            logger.info("Expired %d overdue workflow approval(s)", len(expired))
    finally:
        # The lock is a lease, not released here -- it expires on its own just before the next run,
        # so duplicate chains die while this one carries on. Always re-enqueue the single survivor.
        sweep_approval_deadlines.apply_async(countdown=SWEEP_INTERVAL)
