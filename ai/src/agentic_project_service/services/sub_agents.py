"""An agent that takes part in an orchestration. Part of Socket.

The orchestration engines start every member with the same call:
``agent.run(input, context, tools, max_steps)``. That call knows nothing of the
agent's own settings, tool rules and hooks, so in 0.15.0 a member ran with
defaults, and a rule that forbids a tool call held only when the agent ran by
itself. ``SubAgent`` fills in what the call leaves out:

* temperature, max tokens, fallback model, step limit and time limit
* tool rules and hooks, approval included: the run waits under its own run id,
  which the ``approval_requested`` event carries
* on every event it causes, who caused it (``agent_id``, ``agent_name`` and the
  ``run_id`` of the member's own run)
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import replace
from typing import Any

from agentic import Agent

from .run_registry import register_run, unregister_run

# The engines' own limit when neither the agent nor its place in the
# orchestration sets one.
DEFAULT_MAX_STEPS = 10


class SubAgent(Agent):
    def __init__(
        self,
        *,
        agent_id: str,
        settings: dict[str, Any] | None = None,
        entity_config: dict[str, Any] | None = None,
        tool_rules: dict[str, list[dict]] | None = None,
        hooks: list | None = None,
        owner_user_id: str | None = None,
        **kwargs: Any,
    ) -> None:
        settings = settings or {}
        super().__init__(
            temperature=settings.get("temperature"),
            max_tokens=settings.get("max_tokens"),
            reasoning_effort=settings.get("reasoning_effort"),
            **kwargs,
        )
        self.agent_id = agent_id
        self._fallback_model = settings.get("fallback_model")
        self._timeout_seconds = settings.get("timeout_seconds")
        # What the orchestration says about this member wins over the agent.
        self._max_steps = (
            (entity_config or {}).get("max_steps") or settings.get("max_steps") or DEFAULT_MAX_STEPS
        )
        self._tool_rules = tool_rules
        self._hooks = hooks
        self._owner_user_id = owner_user_id

    def run(self, input, session=None, context=None, tools=None, max_steps=None, **kwargs):  # noqa: A002
        kwargs.setdefault("fallback_model", self._fallback_model)
        kwargs.setdefault("timeout_seconds", self._timeout_seconds)
        kwargs.setdefault("tool_rules", self._tool_rules or None)
        kwargs.setdefault("hooks", self._hooks or None)
        if context is not None:
            # A copy: the engines read the child context after the run, and the
            # events they emit themselves are the orchestration's.
            context = replace(
                context, on_event=_signed(context.on_event, self, context.execution_id)
            )
        waits_for_approval = context is not None and any(
            getattr(hook, "type", None) == "approval" for hook in self._hooks or []
        )
        if waits_for_approval:
            register_run(context.execution_id, context, owner_user_id=self._owner_user_id)
        try:
            return super().run(
                input,
                session=session,
                context=context,
                tools=tools,
                max_steps=self._max_steps,
                **kwargs,
            )
        finally:
            if waits_for_approval:
                unregister_run(context.execution_id)


def _signed(on_event: Callable[[dict], None] | None, agent: SubAgent, run_id: str):
    if on_event is None:
        return None

    def forward(event: dict) -> None:
        # A new dict: the engine keeps the event itself for the member's own run.
        on_event(
            {**event, "agent_id": agent.agent_id, "agent_name": agent.name, "run_id": run_id}
        )

    return forward


def is_member_event(event: dict) -> bool:
    """Whether a member caused this event, not the orchestration itself."""
    return bool(event.get("agent_id"))
