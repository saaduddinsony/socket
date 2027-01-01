"""Durable state for workflow approvals: who may answer, first-answer-wins, and the run checkpoint.

Pure helpers (no database) hold the rules so they can be tested on their own: who may approve,
checked against the person's roles AT THE MOMENT OF THE ANSWER, and what the approver is shown with
secrets hidden. The database helpers persist the pending approval, the one-winner decision, the run
checkpoint, the deadline sweep, and a cancel.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import text

from ..db import AI_SCHEMA, db

# Field names that hold a secret are never shown to the approver, whatever the query calls them.
_SECRET_NAME = re.compile(
    r"(password|secret|token|api[_-]?key|private[_-]?key|credential|authorization|bearer|"
    r"access[_-]?key|client[_-]?secret|passwd|pwd|ssn|card[_-]?number)",
    re.IGNORECASE,
)
_REDACTED = "\u2022\u2022\u2022 hidden"


def redact_secrets(value: Any) -> Any:
    """Copy a value with any secret-named field hidden, for showing the approver."""
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            out[k] = (
                _REDACTED if isinstance(k, str) and _SECRET_NAME.search(k) else redact_secrets(v)
            )
        return out
    if isinstance(value, list):
        return [redact_secrets(v) for v in value]
    return value


@dataclass
class Decider:
    user_id: str
    roles: tuple[str, ...]  # the person's roles as read NOW, at the moment of the answer


# --- Signed decider assertion ----------------------------------------------
#
# The AI service never trusts a decider from a plain request body: anyone with the service key, or
# who reaches the generic project-api proxy, could then forge the approver and their role. Instead
# the dashboard's identity route (which resolves the signed-in member + their current role) mints a
# short-lived HMAC statement over the decision, signed with a key only the backend and the dashboard
# server hold. The AI service verifies it here and uses the identity FROM the statement.
#
# The key is a secret of its own that the AI service and the dashboard server share: the one in
# APPROVAL_SIGNING_KEY, or the file that APPROVAL_SIGNING_KEY_FILE names. It is NOT kept in the
# database: a Developer's SQL editor runs as a superuser/owner that bypasses table grants, and a
# backup or a branch would carry a stored key along. Without the key the service cannot verify a
# statement, so approvals refuse; nothing else stops.

_ASSERTION_AUD = "workflow-approval"
_ASSERTION_MAX_AGE = 300  # the dashboard sets a short exp; this caps it even if the clock is off
_RUN_STATE_AUD = "workflow-run-state"


def signing_key() -> str | None:
    """The approval signing key, read on each call (cheap; no caching needed)."""
    key = os.environ.get("APPROVAL_SIGNING_KEY")
    path = os.environ.get("APPROVAL_SIGNING_KEY_FILE")
    if not key and path:
        try:
            with open(path, encoding="utf-8") as file:
                key = file.read().strip()
        except OSError:
            return None
    return key or None


def _hmac_hex(message: str) -> str | None:
    key = signing_key()
    if not key:
        return None
    return hmac.new(key.encode(), message.encode(), hashlib.sha256).hexdigest()


def _canonical(obj: Any) -> str:
    """Stable JSON for signing — sorted keys, no insignificant whitespace."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"))


def sign_run_state(run_state: dict) -> dict:
    """Wrap the run_state in a signed envelope {body, sig}.

    The AI service signs its own frozen snapshot and checkpoint so that a hand-edited run_state
    (the SQL editor can write this column as a superuser) is caught before a run resumes on forged
    state. The signed value is the exact JSON STRING the resume path later re-parses and runs, so a
    JSONB round-trip cannot shift it (unlike signing a re-serialized object). With no key, no sig is
    written and verify_run_state refuses the envelope.
    """
    body = _canonical(run_state)
    sig = _hmac_hex(_RUN_STATE_AUD + ":" + body)
    return {"body": body, "sig": sig} if sig is not None else {"body": body}


def run_state_hash(envelope: dict | None) -> str | None:
    """A stable fingerprint of the frozen snapshot: SHA-256 of the exact signed body bytes.

    Used to tie a decision to the snapshot the approver saw — the dashboard puts this hash in the
    signed statement and the run driver compares it before resuming, so a snapshot swapped for
    another run's (or an older snapshot of the same run) no longer matches the decision.
    """
    if not isinstance(envelope, dict):
        return None
    body = envelope.get("body")
    if not isinstance(body, str):
        return None
    return hashlib.sha256(body.encode()).hexdigest()


def verify_run_state(envelope: dict | None, *, execution_id: str, workflow_id: str) -> bool:
    """True only if the envelope is signed by this key AND bound to THIS run.

    The signed body carries the run's identity (execution_id, workflow_id, the pause). Checking it
    means another run's validly-signed snapshot — copied onto this execution by hand — is refused:
    its body names the other execution, so the bind does not match even though the signature does.
    """
    if not isinstance(envelope, dict):
        return False
    body = envelope.get("body")
    sig = envelope.get("sig")
    if not isinstance(body, str) or not isinstance(sig, str):
        return False
    expected = _hmac_hex(_RUN_STATE_AUD + ":" + body)
    if expected is None or not hmac.compare_digest(expected, sig):
        return False
    try:
        bind = (json.loads(body).get("bind")) or {}
    except (TypeError, ValueError):
        return False
    return bind.get("execution_id") == execution_id and bind.get("workflow_id") == workflow_id


def verify_decided_statement(
    statement: Any,
    *,
    approval_id: str,
    execution_id: str,
    workflow_id: str,
    decision: str,
    snapshot_hash: str | None,
) -> bool:
    """Re-check a stored decision statement before a run resumes.

    Like verify_decider_assertion but WITHOUT the freshness window: the statement was fresh when the
    decision was recorded and legitimately ages before the run is driven. The signature, the bound
    ids, the action and the decision must still match, so a status flipped to approved/denied by hand
    (no valid statement, or one that does not match) will not resume. The statement also carries the
    hash of the snapshot the approver saw (``snap``); it must equal the current frozen snapshot's
    hash, so a snapshot swapped for another run's — or an older snapshot of the same run after a
    second pause — no longer matches what was approved.
    """
    if not isinstance(statement, dict):
        return False
    payload_str = statement.get("payload")
    sig = statement.get("sig")
    if not isinstance(payload_str, str) or not isinstance(sig, str):
        return False
    expected = _hmac_hex(payload_str)
    if expected is None or not hmac.compare_digest(expected, sig):
        return False
    try:
        payload = json.loads(payload_str)
    except (TypeError, ValueError):
        return False
    return (
        payload.get("aud") == _ASSERTION_AUD
        and payload.get("act") == "decide"
        and payload.get("approval_id") == approval_id
        and payload.get("execution_id") == execution_id
        and payload.get("workflow_id") == workflow_id
        and payload.get("decision") == decision
        and payload.get("snap") == snapshot_hash
    )


def verify_decider_assertion(
    assertion: dict | None,
    *,
    act: str,
    approval_id: str,
    execution_id: str,
    workflow_id: str,
) -> tuple[Decider | None, str]:
    """Check a minted statement and return the decider it carries, or (None, why).

    The signature is verified over the exact bytes the dashboard signed; then the statement's
    audience, action, target ids and expiry are checked. The decision/identity come from inside the
    signed statement, never from the surrounding request.
    """
    if not isinstance(assertion, dict):
        return None, "A signed approval statement is required"
    payload_str = assertion.get("payload")
    sig = assertion.get("sig")
    if not isinstance(payload_str, str) or not isinstance(sig, str):
        return None, "Malformed approval statement"
    expected = _hmac_hex(payload_str)
    if expected is None:
        return None, "Approval signing key is not available"
    if not hmac.compare_digest(expected, sig):
        return None, "The approval statement's signature did not verify"
    try:
        payload = json.loads(payload_str)
    except (TypeError, ValueError):
        return None, "The approval statement is not valid JSON"
    if payload.get("aud") != _ASSERTION_AUD or payload.get("act") != act:
        return None, "The approval statement is for a different action"
    if (
        payload.get("approval_id") != approval_id
        or payload.get("execution_id") != execution_id
        or payload.get("workflow_id") != workflow_id
    ):
        return None, "The approval statement does not match this approval"
    exp = payload.get("exp")
    now = time.time()
    if not isinstance(exp, int | float) or exp < now or exp > now + _ASSERTION_MAX_AGE:
        return None, "The approval statement has expired"
    user_id = payload.get("user_id")
    if not isinstance(user_id, str) or not user_id:
        return None, "The approval statement names no person"
    roles = payload.get("roles") or []
    if not isinstance(roles, list):
        return None, "The approval statement's roles are malformed"
    return Decider(user_id, tuple(str(r) for r in roles)), payload.get("decision", "")


def verify_initiator_assertion(
    assertion: dict | None, *, workflow_id: str
) -> Decider | None:
    """The signed-in member who started a run, from a statement the dashboard signed.

    The run's initiator decides who may NOT self-approve later, so it must not come from the
    request body (any caller writes that). The dashboard mints an ``act: "initiate"`` statement
    bound to the workflow and signed with the approval key; here it is verified the same way a
    decide statement is. A missing, unsigned or expired statement yields None -- no trusted
    initiator -- never a body-supplied one. The statement binds the workflow (the execution id is
    minted server-side after the request, so it cannot be named in advance); the short expiry and
    the signing key are what make it unforgeable.
    """
    if not isinstance(assertion, dict):
        return None
    payload_str = assertion.get("payload")
    sig = assertion.get("sig")
    if not isinstance(payload_str, str) or not isinstance(sig, str):
        return None
    expected = _hmac_hex(payload_str)
    if expected is None or not hmac.compare_digest(expected, sig):
        return None
    try:
        payload = json.loads(payload_str)
    except (TypeError, ValueError):
        return None
    if payload.get("aud") != _ASSERTION_AUD or payload.get("act") != "initiate":
        return None
    if payload.get("workflow_id") != workflow_id:
        return None
    exp = payload.get("exp")
    now = time.time()
    if not isinstance(exp, int | float) or exp < now or exp > now + _ASSERTION_MAX_AGE:
        return None
    user_id = payload.get("user_id")
    if not isinstance(user_id, str) or not user_id:
        return None
    roles = payload.get("roles") or []
    if not isinstance(roles, list):
        return None
    return Decider(user_id, tuple(str(r) for r in roles))


def is_authorized(
    approvers: dict, allow_self_approve: bool, initiator_id: str | None, decider: Decider
) -> tuple[bool, str]:
    """Whether this person may answer this approval, checked against their current roles.

    ``approvers`` is {"roles": [...], "users": [...]}. The run's initiator may not answer their own
    run unless the owner turned that on. A person removed from the team (no matching role now) can't
    answer even if they could when the run stopped, because the roles are read at answer time.
    """
    if initiator_id is not None and decider.user_id == initiator_id and not allow_self_approve:
        return False, "You can't approve a run you started."
    allowed_users = set(approvers.get("users") or [])
    allowed_roles = set(approvers.get("roles") or [])
    if decider.user_id in allowed_users:
        return True, ""
    if allowed_roles & set(decider.roles):
        return True, ""
    return False, "You're not allowed to approve this run."


# --- Database helpers -------------------------------------------------------


def save_run_state(execution_id: str, run_state: dict) -> None:
    """Store the frozen snapshot + checkpoint (finished outputs, visits, started marks), signed.

    Also stamps last_progress_at: this is a heartbeat the deadline sweep reads to tell a run that is
    still working from one whose worker died mid-leg."""
    db.session.execute(
        text(
            f'UPDATE "{AI_SCHEMA}".workflow_executions '
            "SET run_state = CAST(:s AS jsonb), last_progress_at = NOW() WHERE id = :id"
        ),
        {"s": json.dumps(sign_run_state(run_state)), "id": execution_id},
    )
    db.session.commit()


def runs_to_resume_after_answer() -> list[str]:
    """Execution ids still 'awaiting_approval' whose latest approval is already answered.

    If a worker stopped between recording a decision and the queued resume (or an expiry's resume
    was lost), the approval reads approved/denied/expired but the run never moved. The sweep re-drives
    these; the resume's own claim guard keeps it idempotent if a stray resume is still queued."""
    rows = db.session.execute(
        text(f"""
            SELECT DISTINCT e.id
            FROM "{AI_SCHEMA}".workflow_executions e
            JOIN "{AI_SCHEMA}".workflow_approvals a ON a.execution_id = e.id
            WHERE e.status = 'awaiting_approval'
              AND a.status IN ('approved','denied','expired')
        """)
    ).fetchall()
    return [str(r[0]) for r in rows]


def stale_running_runs(max_age_seconds: int) -> list[str]:
    """Execution ids stuck 'running' with a frozen snapshot and no progress for too long.

    A leg caps its own run at the leg timeout and fails itself on TimeoutError; so a run still
    'running' with no heartbeat for longer than that can only be one whose worker died after it
    claimed the run but before it could finish or fail. These are ended as needs-attention, never
    re-driven by the sweep (an effectful block may have half-run)."""
    rows = db.session.execute(
        text(f"""
            SELECT id FROM "{AI_SCHEMA}".workflow_executions
            WHERE status = 'running' AND run_state IS NOT NULL
              AND last_progress_at IS NOT NULL
              AND last_progress_at < NOW() - make_interval(secs => :age)
        """),
        {"age": max_age_seconds},
    ).fetchall()
    return [str(r[0]) for r in rows]


def get_run_state_envelope(execution_id: str) -> dict | None:
    """The raw stored {body, sig} envelope, for verification before resuming."""
    row = db.session.execute(
        text(f'SELECT run_state FROM "{AI_SCHEMA}".workflow_executions WHERE id = :id'),
        {"id": execution_id},
    ).fetchone()
    return (row[0] if row else None) or None


def get_run_state(execution_id: str) -> dict | None:
    """The run_state the AI service stored, parsed back from its signed envelope."""
    envelope = get_run_state_envelope(execution_id)
    if not isinstance(envelope, dict):
        return None
    body = envelope.get("body")
    if not isinstance(body, str):
        return None
    try:
        return json.loads(body)
    except (TypeError, ValueError):
        return None


def approved_decisions_valid(execution_id: str, snapshot_hash: str | None) -> bool:
    """True unless some 'approved' row for this run lacks a statement that re-verifies.

    A run resumes past an approval gate only on an 'approved' row. The SQL editor can flip a row to
    'approved' by hand, but it cannot mint the signed statement the dashboard stores with a genuine
    approval, so that forged row fails here and the run will not continue. The statement is also tied
    to the snapshot the approver saw (``snapshot_hash``), so a swapped or stale snapshot is refused.
    Denied/expired rows carry no continuation and are not checked.
    """
    rows = db.session.execute(
        text(
            f'SELECT id, workflow_id, decided_statement FROM "{AI_SCHEMA}".workflow_approvals '
            "WHERE execution_id = :e AND status = 'approved'"
        ),
        {"e": execution_id},
    ).fetchall()
    for r in rows:
        if not verify_decided_statement(
            r[2],
            approval_id=str(r[0]),
            execution_id=str(execution_id),
            workflow_id=str(r[1]),
            decision="approve",
            snapshot_hash=snapshot_hash,
        ):
            return False
    return True


def record_pending(
    *,
    execution_id: str,
    workflow_id: str,
    block_id: str,
    visit: int,
    approvers: dict,
    allow_self_approve: bool,
    initiator: dict | None,
    summary: dict | None,
    deadline: datetime,
) -> None:
    """Record one pending approval and mark the run awaiting-approval, in one transaction."""
    db.session.execute(
        text(f"""
            INSERT INTO "{AI_SCHEMA}".workflow_approvals
                (execution_id, workflow_id, block_id, visit, status, approvers,
                 allow_self_approve, initiator, summary, deadline)
            VALUES
                (:eid, :wid, :bid, :visit, 'pending', CAST(:appr AS jsonb),
                 :self, CAST(:init AS jsonb), CAST(:sum AS jsonb), :deadline)
            ON CONFLICT (execution_id, block_id, visit) DO NOTHING
        """),
        {
            "eid": execution_id,
            "wid": workflow_id,
            "bid": block_id,
            "visit": visit,
            "appr": json.dumps(approvers),
            "self": allow_self_approve,
            "init": json.dumps(initiator),
            "sum": json.dumps(summary),
            "deadline": deadline,
        },
    )
    db.session.execute(
        text(
            f'UPDATE "{AI_SCHEMA}".workflow_executions '
            "SET status = 'awaiting_approval' WHERE id = :id AND status = 'running'"
        ),
        {"id": execution_id},
    )
    db.session.commit()


def decide(
    approval_id: str,
    decision: str,
    decided_by: dict,
    reason: str | None,
    statement: dict | None = None,
) -> bool:
    """Record approve/deny, first answer wins. Returns True if THIS call recorded it.

    The write only lands while the row is still pending, so a second answer arriving at the same
    moment finds nothing to update and loses. The signed statement that authorized the decision is
    stored alongside it, so the run driver can verify it again before resuming (a status flipped by
    hand carries no valid statement).
    """
    assert decision in ("approved", "denied")
    result = db.session.execute(
        text(f"""
            UPDATE "{AI_SCHEMA}".workflow_approvals
            SET status = :st, decided_by = CAST(:by AS jsonb),
                decided_statement = CAST(:stmt AS jsonb), decided_at = NOW(), reason = :reason
            WHERE id = :id AND status = 'pending'
        """),
        {
            "st": decision,
            "by": json.dumps(decided_by),
            "stmt": json.dumps(statement) if statement is not None else None,
            "reason": reason,
            "id": approval_id,
        },
    )
    db.session.commit()
    return result.rowcount == 1


def expire_due(now: datetime | None = None) -> list[dict]:
    """Mark overdue pending approvals expired (they take the deny path). Returns what expired."""
    now = now or datetime.now(UTC)
    rows = db.session.execute(
        text(f"""
            UPDATE "{AI_SCHEMA}".workflow_approvals
            SET status = 'expired', decided_at = NOW()
            WHERE status = 'pending' AND deadline IS NOT NULL AND deadline <= :now
            RETURNING id, execution_id, block_id, visit
        """),
        {"now": now},
    ).fetchall()
    db.session.commit()
    return [{"id": r[0], "execution_id": r[1], "block_id": r[2], "visit": r[3]} for r in rows]


def cancel_run(execution_id: str) -> None:
    """Cancel a waiting run: its pending approval is void and the run won't resume."""
    db.session.execute(
        text(f"""
            UPDATE "{AI_SCHEMA}".workflow_approvals SET status = 'cancelled', decided_at = NOW()
            WHERE execution_id = :id AND status = 'pending'
        """),
        {"id": execution_id},
    )
    db.session.execute(
        text(
            f'UPDATE "{AI_SCHEMA}".workflow_executions '
            "SET status = 'cancelled' WHERE id = :id AND status = 'awaiting_approval'"
        ),
        {"id": execution_id},
    )
    db.session.commit()
