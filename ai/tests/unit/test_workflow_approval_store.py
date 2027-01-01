"""Pure rules for workflow approvals: who may answer (at answer time), and hiding secrets."""

from agentic_project_service.services.workflow_approval_store import (
    Decider,
    is_authorized,
    redact_secrets,
)

RULE = {"roles": ["owner", "admin"], "users": ["u-named"]}


def test_a_named_user_or_a_matching_role_may_approve():
    ok, _ = is_authorized(RULE, False, "u-starter", Decider("u-named", ()))
    assert ok
    ok, _ = is_authorized(RULE, False, "u-starter", Decider("u-other", ("admin",)))
    assert ok


def test_the_initiator_cannot_approve_their_own_run_unless_allowed():
    ok, why = is_authorized(RULE, False, "u-boss", Decider("u-boss", ("owner",)))
    assert not ok and "started" in why
    ok, _ = is_authorized(RULE, True, "u-boss", Decider("u-boss", ("owner",)))
    assert ok  # owner turned on self-approval


def test_rights_are_checked_at_answer_time():
    # Was an admin when the run stopped; now has no roles (removed from the team) -> denied.
    ok, why = is_authorized(RULE, False, "u-starter", Decider("u-exadmin", ()))
    assert not ok and "not allowed" in why


def test_someone_outside_the_rule_may_not_approve():
    ok, _ = is_authorized(RULE, False, "u-starter", Decider("u-stranger", ("member",)))
    assert not ok


def test_secret_named_fields_are_hidden_for_the_approver():
    shown = redact_secrets(
        {
            "sql": "UPDATE t SET x=1",
            "recipient": "sam@example.com",
            "api_key": "sk-live-123",
            "nested": {"password": "p", "note": "ok"},
            "items": [{"token": "t"}, {"plain": "v"}],
        }
    )
    assert shown["sql"] == "UPDATE t SET x=1"
    assert shown["recipient"] == "sam@example.com"
    assert shown["api_key"] != "sk-live-123" and "hidden" in shown["api_key"]
    assert "hidden" in shown["nested"]["password"] and shown["nested"]["note"] == "ok"
    assert "hidden" in shown["items"][0]["token"] and shown["items"][1]["plain"] == "v"
