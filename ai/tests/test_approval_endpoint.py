"""Tests for the run approval endpoint and run registry."""

from agentic.execution.context import ExecutionContext

from agentic_project_service.routes.agents import stamp_approval_gate
from agentic_project_service.services.run_registry import (
    approval_gate_id,
    claim_approval,
    get_active_run_context,
    note_approval_gate,
    register_run,
    unregister_run,
)

# ---------------------------------------------------------------------------
# Unit tests — registry functions directly
# ---------------------------------------------------------------------------


def test_registry_flow():
    ctx = ExecutionContext(execution_id="test")
    register_run("run_123", ctx)
    assert get_active_run_context("run_123") is ctx
    unregister_run("run_123")
    assert get_active_run_context("run_123") is None


def test_registry_get_missing_returns_none():
    assert get_active_run_context("nonexistent_run") is None


def test_registry_unregister_missing_is_safe():
    # Should not raise
    unregister_run("run_does_not_exist")


def test_registry_overwrite():
    ctx1 = ExecutionContext(execution_id="a")
    ctx2 = ExecutionContext(execution_id="b")
    register_run("run_x", ctx1)
    register_run("run_x", ctx2)
    assert get_active_run_context("run_x") is ctx2
    unregister_run("run_x")


# ---------------------------------------------------------------------------
# Integration tests — approve endpoint
# ---------------------------------------------------------------------------


class TestApproveEndpoint:
    def test_approve_unknown_run_returns_404(self, client, mock_auth, auth_headers):
        """Calling approve with a run_id that has no active context → 404."""
        resp = client.post(
            "/api/agents/runs/nonexistent_run_id/approve",
            json={"approved": True},
            headers=auth_headers,
        )
        assert resp.status_code == 404
        data = resp.get_json()
        assert "error" in data

    def test_approve_requires_auth(self, client):
        """Approve endpoint rejects unauthenticated requests."""
        resp = client.post(
            "/api/agents/runs/some_run_id/approve",
            json={"approved": True},
        )
        assert resp.status_code == 401

    def test_approve_active_run_resumes(self, client, mock_auth, auth_headers):
        """Approve endpoint calls set_approval_decision on the context and returns 200."""
        ctx = ExecutionContext(execution_id="run_test_approve")
        register_run("run_test_approve", ctx)

        try:
            resp = client.post(
                "/api/agents/runs/run_test_approve/approve",
                json={"approved": True, "tool_call_id": "tc_abc"},
                headers=auth_headers,
            )
            assert resp.status_code == 200
            data = resp.get_json()
            assert data["status"] == "resumed"
        finally:
            unregister_run("run_test_approve")


# ---------------------------------------------------------------------------
# Unit tests — the approval-gate id that stops a stale double-click
# ---------------------------------------------------------------------------


def test_claim_approval_matches_and_consumes():
    run = "run_gate"
    try:
        # No gate instrumented: an id-less answer claims (legacy, nothing consumed); a named id
        # finds nothing waiting.
        assert claim_approval(run, {"approved": True}) == (True, None)
        assert claim_approval(run, {"approved": True, "approval_id": "x"}) == (False, None)

        gate = note_approval_gate(run)
        assert claim_approval(run, {"approved": True, "approval_id": "stale"}) == (False, None)
        # Claiming the waiting gate consumes it: a second claim of the same id finds nothing.
        assert claim_approval(run, {"approved": True, "approval_id": gate}) == (True, gate)
        assert claim_approval(run, {"approved": True, "approval_id": gate}) == (False, None)
    finally:
        unregister_run(run)


def test_claim_approval_idless_consumes_so_a_second_idless_finds_nothing():
    run = "run_gate_idless"
    try:
        note_approval_gate(run)  # the run's single, first gate
        first = claim_approval(run, {"approved": True})
        assert first[0] is True and first[1] is not None  # claimed and consumed the gate id
        # A second id-less answer at the same gate now finds nothing waiting.
        assert claim_approval(run, {"approved": True}) == (False, None)
    finally:
        unregister_run(run)


class TestApproveEndpointGateId:
    def test_stale_approval_id_is_refused(self, client, mock_auth, auth_headers):
        """A second click naming the already-answered gate must not answer the next question."""
        ctx = ExecutionContext(execution_id="run_stale")
        register_run("run_stale", ctx)
        note_approval_gate("run_stale")  # a gate is waiting with its own id
        try:
            resp = client.post(
                "/api/agents/runs/run_stale/approve",
                json={"approved": True, "approval_id": "a-different-gate"},
                headers=auth_headers,
            )
            assert resp.status_code == 404
            # the real gate is still waiting (the stale id consumed nothing)
            assert approval_gate_id("run_stale") is not None
        finally:
            unregister_run("run_stale")

    def test_matching_id_resumes_then_is_consumed(self, client, mock_auth, auth_headers):
        ctx = ExecutionContext(execution_id="run_match")
        register_run("run_match", ctx)
        gate = note_approval_gate("run_match")
        try:
            first = client.post(
                "/api/agents/runs/run_match/approve",
                json={"approved": True, "approval_id": gate},
                headers=auth_headers,
            )
            assert first.status_code == 200
            # A duplicate click with the SAME id now finds the gate consumed → 404.
            second = client.post(
                "/api/agents/runs/run_match/approve",
                json={"approved": True, "approval_id": gate},
                headers=auth_headers,
            )
            assert second.status_code == 404
        finally:
            unregister_run("run_match")

    def test_decision_without_id_still_resumes(self, client, mock_auth, auth_headers):
        """Older dashboards send no approval_id; they must keep working while updates roll out."""
        ctx = ExecutionContext(execution_id="run_noid")
        register_run("run_noid", ctx)
        note_approval_gate("run_noid")
        try:
            resp = client.post(
                "/api/agents/runs/run_noid/approve",
                json={"approved": True},
                headers=auth_headers,
            )
            assert resp.status_code == 200
        finally:
            unregister_run("run_noid")


def test_idless_answer_only_while_a_single_gate_ever_opened():
    run = "run_lifetime"
    try:
        note_approval_gate(run)  # question 1 — the run's only gate so far
        note_approval_gate(run)  # question 2 has now opened in this run's life
        # id-less can no longer claim once a second gate has ever opened
        assert claim_approval(run, {"approved": True}) == (False, None)
    finally:
        unregister_run(run)


class TestApproveEndpointLifetimeIdless:
    def test_two_idless_answers_on_q1_do_not_approve_q2(self, client, mock_auth, auth_headers):
        """The reviewer's case: two id-less answers fired at question 1 must not answer question 2."""
        ctx = ExecutionContext(execution_id="run_q")
        register_run("run_q", ctx)
        note_approval_gate("run_q")  # question 1 opens
        try:
            first = client.post(
                "/api/agents/runs/run_q/approve", json={"approved": True}, headers=auth_headers
            )
            assert first.status_code == 200  # an old dashboard answers the only question so far
            note_approval_gate("run_q")  # the run moves on and asks question 2
            second = client.post(
                "/api/agents/runs/run_q/approve", json={"approved": True}, headers=auth_headers
            )
            assert second.status_code == 404  # the stale id-less double-click cannot answer Q2
        finally:
            unregister_run("run_q")


class TestApproveEndpointBackToBackGates:
    def test_two_questions_in_one_turn_are_both_answered(self, client, mock_auth, auth_headers):
        """One turn asks two tools: answering question 1 must NOT wipe question 2's id (the old
        check->set->clear race), so the right answer to question 2 still lands."""
        ctx = ExecutionContext(execution_id="run_b2b")
        register_run("run_b2b", ctx)
        g1 = note_approval_gate("run_b2b")  # question 1 opens
        try:
            r1 = client.post(
                "/api/agents/runs/run_b2b/approve",
                json={"approved": True, "approval_id": g1},
                headers=auth_headers,
            )
            assert r1.status_code == 200
            g2 = note_approval_gate("run_b2b")  # question 2 opens (its id must survive)
            assert g2 != g1
            r2 = client.post(
                "/api/agents/runs/run_b2b/approve",
                json={"approved": True, "approval_id": g2},
                headers=auth_headers,
            )
            assert r2.status_code == 200  # not a 404/hang
        finally:
            unregister_run("run_b2b")


def test_two_threads_racing_one_gate_exactly_one_claims():
    """Against the real registry lock (the actual part, not a stand-in): two threads answer the same
    gate at the same instant; exactly one claims it. Run many rounds to shake out the race."""
    import threading

    for i in range(200):
        run = f"run_race_{i}"
        gate = note_approval_gate(run)
        decision = {"approved": True, "approval_id": gate}
        results: list[tuple[bool, object]] = []
        lock = threading.Lock()
        start = threading.Barrier(2)

        def answer(start=start, run=run, decision=decision, results=results, lock=lock):
            start.wait()
            res = claim_approval(run, decision)
            with lock:
                results.append(res)

        t1, t2 = threading.Thread(target=answer), threading.Thread(target=answer)
        t1.start(); t2.start(); t1.join(); t2.join()

        claimed = [r for r in results if r[0]]
        assert len(claimed) == 1, f"round {i}: expected exactly one claim, got {results}"
        unregister_run(run)


# ---------------------------------------------------------------------------
# Sub-agent approvals — the gate waits under the MEMBER's own run id
# ---------------------------------------------------------------------------


class TestSubAgentApprovalGate:
    def test_member_gate_is_noted_under_the_members_own_run(self):
        """A sub-agent's approval_requested event carries the member's own run id (sub_agents._signed
        stamps it). The gate must be noted on THAT run, which the dashboard answers — not on the
        parent stream, where the member's answer would then find no gate and 404."""
        parent, member = "run_parent", "run_member"
        try:
            register_run(member, ExecutionContext(execution_id=member))  # sub_agents.run does this
            event = {"type": "approval_requested", "run_id": member}
            gid = stamp_approval_gate(event, parent)
            assert event["approval_id"] == gid
            assert approval_gate_id(member) == gid  # noted on the member's run
            assert approval_gate_id(parent) is None  # NOT on the parent stream
            assert claim_approval(member, {"approved": True, "approval_id": gid}) == (True, gid)
        finally:
            unregister_run(member)

    def test_top_level_gate_falls_to_the_stream_run(self):
        run = "run_top"
        try:
            register_run(run, ExecutionContext(execution_id=run))
            event = {"type": "approval_requested"}  # a top-level event carries no distinct run id
            gid = stamp_approval_gate(event, run)
            assert approval_gate_id(run) == gid
        finally:
            unregister_run(run)

    def test_parent_agents_member_asks_twice_both_answered(self, client, mock_auth, auth_headers):
        """A parent agent's member asks two approval questions; each is answered against the member's
        run id, by id. Both must resume — the second not refused for want of a gate on the member."""
        member = "run_member_twice"
        ctx = ExecutionContext(execution_id=member)
        register_run(member, ctx)
        try:
            g1 = stamp_approval_gate({"type": "approval_requested", "run_id": member}, "run_parent2")
            r1 = client.post(
                f"/api/agents/runs/{member}/approve",
                json={"approved": True, "approval_id": g1},
                headers=auth_headers,
            )
            assert r1.status_code == 200
            ctx.reset_approval()  # the run consumes the decision and opens its next question
            g2 = stamp_approval_gate({"type": "approval_requested", "run_id": member}, "run_parent2")
            assert g2 != g1
            r2 = client.post(
                f"/api/agents/runs/{member}/approve",
                json={"approved": False, "approval_id": g2},
                headers=auth_headers,
            )
            assert r2.status_code == 200
        finally:
            unregister_run(member)
