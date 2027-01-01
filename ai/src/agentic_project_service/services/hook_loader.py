# services/hook_loader.py
"""Load hooks and tool rules for agent/orchestration execution."""

import logging
from agentic.agent.hooks import HookConfig
from ..models.tenant import AgentTool

logger = logging.getLogger(__name__)


def load_hooks_for_agent(agent_id: str) -> list[HookConfig]:
    """Load hook configs from ai.hooks for an agent."""
    # Import here to avoid circular imports at module level
    from ..models.tenant import Hook

    rows = (
        Hook.query.filter_by(agent_id=agent_id, enabled=True)
        .order_by(Hook.position, Hook.created_at)
        .all()
    )
    hooks = [_hook_config_for_row(row) for row in rows]
    return hooks + _ask_before_programs(agent_id, hooks)


def _hook_config_for_row(row) -> HookConfig:
    """The runnable HookConfig for a hook row, with its headers decrypted back in.

    A hook whose stored header can't be read (no key, another key, or the row moved to another
    url) is replaced by one that DENIES: on a blocking event (PreToolUse, OnRunStart,
    OnDelegation, PreResponse) it stops the gated call with a message that names the hook and asks
    for its header again; on a non-blocking event the engine treats a block as inert, so it only
    records the line in the run. A hook with no stored header is returned unchanged."""
    try:
        cfg = row.get_config()
    except Exception:
        logger.warning(
            "Hook %s (event=%s, type=%s): its stored header can't be read; denying the gated "
            "call until the header is re-entered",
            row.id,
            row.event,
            row.type,
        )
        return _unreadable_hook_denier(row)
    return HookConfig(
        event=row.event,
        type=row.type,
        config=cfg,
        matcher=row.matcher,
        enabled=row.enabled,
        id=str(row.id),
        position=row.position,
    )


def _unreadable_hook_denier(row) -> HookConfig:
    """Stand-in for a hook whose stored header can't be decrypted: a rule hook that always
    denies. The ``_ MATCHES .*`` condition matches every tool call (a non-existent field reads as
    ``""`` and ``.*`` matches it). It fires on the hook's own event and only for its matcher, so
    unrelated tools still run; on a non-blocking event the engine records the line but drops the
    block."""
    hook_id = str(row.id)
    message = (
        f"Hook {hook_id} could not run: its stored header can't be read "
        "(the key is missing, has changed, or the hook was moved). "
        "Re-enter the hook's header. The gated call was blocked."
    )
    return HookConfig(
        event=row.event,
        type="rule",
        config={"condition": "_ MATCHES .*", "action": "deny", "message": message},
        matcher=row.matcher,
        id=hook_id,
        position=row.position,
    )


def _ask_before_programs(agent_id: str, hooks: list[HookConfig]) -> list[HookConfig]:
    """Socket: an agent asks a person before it runs a program, unless that was switched off.

    The question is not a row in ai.hooks: an agent that got the tool in any way (the
    dashboard, the API, a copy of a project) asks, and only ``ask_first: false`` on the
    tool itself changes that. It comes last, so nobody is asked about a call that a hook
    of the agent forbids anyway.
    """
    assignments = AgentTool.query.filter_by(
        agent_id=agent_id, tool_type="builtin", tool_name="code_execute"
    ).all()
    if not assignments or all(
        (a.config_override or {}).get("ask_first") is False for a in assignments
    ):
        return []
    asks_already = any(
        hook.event == "PreToolUse"
        and hook.type == "approval"
        and hook.matcher in (None, "", "code_execute")
        for hook in hooks
    )
    if asks_already:
        return []
    return [
        HookConfig(
            event="PreToolUse",
            type="approval",
            config={"message": "This agent wants to run a program"},
            matcher="code_execute",
        )
    ]


def load_hooks_for_orchestration(orchestration_id: str) -> list[HookConfig]:
    """Load hook configs from ai.hooks for an orchestration."""
    from ..models.tenant import Hook

    # Defense-in-depth: `approval` hooks are rejected at create for
    # orchestrations (no approve endpoint), but filter them at load too so a
    # direct-SQL row can't hang a run on the un-serviceable approval wait.
    rows = (
        Hook.query.filter_by(orchestration_id=orchestration_id, enabled=True)
        .filter(Hook.type != "approval")
        .order_by(Hook.position, Hook.created_at)
        .all()
    )
    return [_hook_config_for_row(row) for row in rows]


def load_tool_rules_for_agent(agent_id: str) -> dict[str, list[dict]]:
    """Load runtime input rules from agent_tools.config_override.

    Returns: dict mapping tool_name -> list of rule dicts.
    Only includes tools that have rules configured.
    """
    assignments = AgentTool.query.filter_by(agent_id=agent_id).all()
    rules = {}
    for a in assignments:
        override = a.config_override or {}
        if "rules" in override and override["rules"]:
            rules[a.tool_name] = override["rules"]
    return rules
