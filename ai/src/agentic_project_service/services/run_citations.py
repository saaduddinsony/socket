"""What agent runs and orchestration runs share about citations. Part of Socket.

* :func:`carry_over` lets a conversation keep its citations. An answer often
  builds on a document that an earlier turn found. Without this the new turn has
  nothing to cite, because a run numbers only what it retrieved itself. The units
  the last answers cited get keys in the new run, and the earlier answers are
  replayed to the model with those keys.
* :func:`finish` turns the model's ``[n]`` marks into the citations of the run.
* Orchestration runs keep their citations in the run's own events, so they need
  no new table: deleting, backing up and restoring a run covers them.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import text
from sqlalchemy.orm import Session

from .citation_registry import KIND_KB_CHUNK, CitationRegistry, CitationUnit, unit_payload
from .citations import CITATION_PATTERN, build_citation_instruction, parse_citations_from_response
from .page_citations import META_KEY, add_pages, lift_pages

logger = logging.getLogger(__name__)

AI_SCHEMA = "ai"
CITATIONS_EVENT = "citations"

# How far back a conversation keeps its citations, and how many.
CARRIED_RUNS = 5
CARRIED_UNITS = 30

CARRIED_INSTRUCTION = (
    "Your earlier answers in this conversation carry citation keys too. When you "
    "repeat or build on something from them, cite the same key."
)
SUPERVISOR_INSTRUCTION = (
    "The specialists' answers already carry citation keys such as [4]. Keep each key "
    "next to the statement it supports, exactly as given, and never renumber them."
)


def citation_instruction(carried: bool = False, supervisor: bool = False) -> str:
    parts = [build_citation_instruction()]
    if supervisor:
        parts.append(SUPERVISOR_INSTRUCTION)
    if carried:
        parts.append(CARRIED_INSTRUCTION)
    return "\n".join(parts)


@dataclass
class CarryOver:
    """The units an earlier turn cited, and their keys in this run."""

    units: list[CitationUnit] = field(default_factory=list)
    # run -> {the key its answer used: the position of the unit in ``units``}
    positions: dict[str, dict[str, int]] = field(default_factory=dict)
    first_key: int = 1

    def __bool__(self) -> bool:
        return bool(self.units)

    def rewrite(self, run: str, content: str) -> str:
        """An earlier answer with this run's keys. Marks without a unit go."""
        known = self.positions.get(run, {})

        def swap(match):
            position = known.get(match.group(1))
            return "" if position is None else f"[{self.first_key + position}]"

        return CITATION_PATTERN.sub(swap, content).strip()

    def register(self, registry: CitationRegistry) -> None:
        keys = registry.register_many(self.units)
        if keys:
            self.first_key = keys[0]

    def extend(self, citation_map: dict[str, dict[str, Any]]) -> None:
        """Add the units to the map of a run that has no registry."""
        self.first_key = len(citation_map) + 1
        for offset, unit in enumerate(self.units):
            key = self.first_key + offset
            citation_map[str(key)] = unit_payload(key, unit)

    def keys(self) -> set[str]:
        return {str(self.first_key + i) for i in range(len(self.units))}


def _unit_from_payload(payload: dict[str, Any]) -> CitationUnit:
    meta = {k: v for k, v in (payload.get("meta") or {}).items() if k != META_KEY}
    return CitationUnit(
        kind=payload.get("kind") or KIND_KB_CHUNK,
        tool_name=payload.get("tool_name"),
        call_id=payload.get("call_id"),
        title=payload.get("title"),
        url=payload.get("url"),
        item_id=payload.get("item_id"),
        source_id=payload.get("source_id"),
        source_name=payload.get("source_name") or "",
        knowledge_base_id=payload.get("knowledge_base_id"),
        text_excerpt=payload.get("text_excerpt") or "",
        meta=meta,
    )


def _identity(unit: CitationUnit) -> tuple:
    if unit.item_id:
        return (unit.kind, unit.item_id)
    return (unit.kind, unit.tool_name, unit.call_id, unit.url, unit.title, unit.text_excerpt)


def collect(runs: list[tuple[str, list[dict[str, Any]]]]) -> CarryOver:
    """``runs`` is newest first: (run, the citations of its answer)."""
    carry = CarryOver()
    seen: dict[tuple, int] = {}
    for run, citations in runs[:CARRIED_RUNS]:
        for payload in citations:
            unit = _unit_from_payload(payload)
            identity = _identity(unit)
            if identity not in seen:
                if len(carry.units) >= CARRIED_UNITS:
                    continue
                seen[identity] = len(carry.units)
                carry.units.append(unit)
            carry.positions.setdefault(run, {})[str(payload["key"])] = seen[identity]
    return carry


def carry_over_agent_session(db_session: Session, session_uuid: str) -> CarryOver:
    """The units the last answers of an agent session cited. Never raises."""
    try:
        return _carry_over_agent_session(db_session, session_uuid)
    except Exception:
        logger.exception("Could not read the citations of the conversation so far")
        db_session.rollback()
        return CarryOver()


def _carry_over_agent_session(db_session: Session, session_uuid: str) -> CarryOver:
    from .session import fetch_citations_for_runs

    rows = db_session.execute(
        text(
            f"""
            SELECT r.id FROM "{AI_SCHEMA}".agent_runs r
            WHERE r.session_id = :session_id AND r.status = 'completed'
              AND EXISTS (SELECT 1 FROM "{AI_SCHEMA}".message_citations c
                          WHERE c.run_id = r.id AND c.cited)
            ORDER BY r.created_at DESC LIMIT :runs
            """
        ),
        {"session_id": session_uuid, "runs": CARRIED_RUNS},
    ).fetchall()
    run_ids = [str(row[0]) for row in rows]
    if not run_ids:
        return CarryOver()
    citations = fetch_citations_for_runs(db_session, run_ids)
    return collect([(run_id, citations.get(run_id, [])) for run_id in run_ids])


def run_citations(events: Any) -> list[dict[str, Any]]:
    """The citations an orchestration run stored in its events."""
    for event in reversed(events if isinstance(events, list) else []):
        if isinstance(event, dict) and event.get("type") == CITATIONS_EVENT:
            found = event.get("citations")
            return [c for c in found if isinstance(c, dict)] if isinstance(found, list) else []
    return []


def without_citations_event(events: Any) -> Any:
    """Events for a reader who gets the citations separately."""
    if not isinstance(events, list):
        return events
    return [e for e in events if not (isinstance(e, dict) and e.get("type") == CITATIONS_EVENT)]


def finish(
    db_session: Session,
    content: str,
    registry: CitationRegistry,
    carried: CarryOver | None = None,
) -> tuple[str, list[dict[str, Any]], list[dict[str, Any]]]:
    """Returns (answer without invalid marks, cited units, all units to store).

    Units of earlier turns are stored again only when this answer cites them.
    """
    citation_map = registry.citation_map()
    content, cited = parse_citations_from_response(content, citation_map)
    cited = add_pages(db_session, content, cited, registry.texts())
    cited = [{**unit, "cited": True} for unit in cited]
    by_key = {unit["key"]: unit for unit in cited}
    carried_keys = carried.keys() if carried else set()
    rows = [
        by_key.get(key) or {**unit, "cited": False}
        for key, unit in citation_map.items()
        if key in by_key or key not in carried_keys
    ]
    return content, cited, rows


__all__ = [
    "CITATIONS_EVENT",
    "CarryOver",
    "carry_over_agent_session",
    "citation_instruction",
    "collect",
    "finish",
    "lift_pages",
    "run_citations",
    "without_citations_event",
]
