"""Citations that last for a whole session, and citations of orchestration runs.

Socket addition. Two things live here.

1. Carrying citations through a session. The history given to the model holds
   earlier answers with their ``[n]`` markers. A new run therefore numbers its
   own units after the highest key the session has used, and a marker that
   points at an earlier unit is resolved against that earlier unit.

2. Orchestration runs. They have no row in ``ai.message_citations`` (that
   table hangs off agent runs), so the units of an orchestration run are kept
   in the run's own ``events`` column as one ``citations`` event. No new
   column or table is needed.
"""

from __future__ import annotations

import logging
from typing import Any

from sqlalchemy import text
from sqlalchemy.orm import Session

from ..db import AI_SCHEMA
from .citations import parse_citations_from_response
from .page_citations import with_page_fields

logger = logging.getLogger(__name__)

CITATIONS_EVENT = "citations"
# Keys are stored in a smallint column for agent runs.
MAX_KEY = 32767

ORCHESTRATION_CITATION_INSTRUCTION = (
    "The answers you receive from agents and tools can contain citation markers "
    "in brackets, like [1] or [12]. When you use a statement from them, keep its "
    "marker right after the statement, unchanged. Never invent, renumber or "
    "merge markers, and do not add a list of sources."
)

SUB_AGENT_CITATION_NOTE = (
    "If the text you are given already contains citation markers like [3], keep "
    "them next to the statements they support."
)


def unit_public(unit: dict[str, Any]) -> dict[str, Any]:
    """A unit as the API returns it, with page fields."""
    return with_page_fields(dict(unit))


# -- agent sessions ---------------------------------------------------------


def load_agent_session_units(db_session: Session, session_uuid: str) -> dict[str, dict[str, Any]]:
    """Every citation unit earlier runs of an agent session stored, by key.

    When two runs stored the same key (a later run cited a carried unit, so it
    saved a copy), the copies are the same unit; the newest row wins.
    """
    try:
        rows = db_session.execute(
            text(
                f"""
                SELECT DISTINCT ON (c.citation_key)
                       c.citation_key, c.item_id, c.source_id, c.text_excerpt, c.meta,
                       s.name AS source_name, c.kind, c.tool_name, c.call_id,
                       c.title, c.url, c.knowledge_base_id
                FROM "{AI_SCHEMA}".message_citations c
                JOIN "{AI_SCHEMA}".agent_runs r ON r.id = c.run_id
                LEFT JOIN "{AI_SCHEMA}".sources s ON s.id = c.source_id
                WHERE r.session_id = CAST(:session AS uuid)
                ORDER BY c.citation_key, r.created_at DESC
                """
            ),
            {"session": session_uuid},
        ).fetchall()
    except Exception:
        logger.exception("Could not load the session's earlier citations")
        db_session.rollback()
        return {}
    units: dict[str, dict[str, Any]] = {}
    for row in rows:
        key = str(row[0])
        units[key] = {
            "key": key,
            "item_id": str(row[1]) if row[1] else None,
            "source_id": str(row[2]) if row[2] else None,
            "text_excerpt": row[3] or "",
            "meta": row[4] or {},
            "source_name": row[5] or "",
            "kind": row[6],
            "tool_name": row[7],
            "call_id": row[8],
            "title": row[9],
            "url": row[10],
            "knowledge_base_id": str(row[11]) if row[11] else None,
            "carried": True,
        }
    return units


def next_key_after(units: dict[str, dict[str, Any]]) -> int:
    """The first key a new run may use after ``units``."""
    highest = 0
    for key in units:
        try:
            highest = max(highest, int(key))
        except (TypeError, ValueError):
            continue
    return highest + 1


def resolve_run_citations(
    content: str,
    run_units: dict[str, dict[str, Any]],
    carried_units: dict[str, dict[str, Any]] | None = None,
) -> tuple[str, list[dict[str, Any]], list[dict[str, Any]]]:
    """Match the answer's markers against this run's and the session's units.

    Returns ``(cleaned content, cited units, rows to store)``. The rows are
    every unit of this run with a ``cited`` flag, plus each carried unit the
    answer cited, so a later run can resolve it again.
    """
    carried_units = carried_units or {}
    combined = {**carried_units, **run_units}
    cleaned, used = parse_citations_from_response(content or "", combined)
    cited_keys = {unit["key"] for unit in used}
    rows = [{**unit, "cited": unit["key"] in cited_keys} for unit in run_units.values()]
    rows.extend(
        {**unit, "cited": True}
        for key, unit in carried_units.items()
        if key in cited_keys and key not in run_units
    )
    cited = [unit_public(row) for row in rows if row["cited"]]
    cited.sort(key=lambda unit: int(unit["key"]))
    return cleaned, cited, rows


# -- orchestration runs -----------------------------------------------------


def citations_event(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """The event that stores an orchestration run's units."""
    return {"type": CITATIONS_EVENT, "units": [_storable(row) for row in rows]}


def _storable(row: dict[str, Any]) -> dict[str, Any]:
    keep = (
        "key",
        "kind",
        "tool_name",
        "call_id",
        "title",
        "url",
        "item_id",
        "source_id",
        "source_name",
        "knowledge_base_id",
        "text_excerpt",
        "meta",
        "cited",
        "agent_name",
    )
    return {name: row.get(name) for name in keep if name in row}


def units_from_events(events: Any, *, cited_only: bool) -> list[dict[str, Any]]:
    """The units an orchestration run stored, newest ``citations`` event."""
    if not isinstance(events, list):
        return []
    for event in reversed(events):
        if isinstance(event, dict) and event.get("type") == CITATIONS_EVENT:
            units = [u for u in event.get("units") or [] if isinstance(u, dict)]
            if cited_only:
                units = [u for u in units if u.get("cited")]
            return [unit_public(u) for u in units]
    return []


def without_citations_event(events: Any) -> Any:
    """Events as clients see them: the storage event is not a stream event."""
    if not isinstance(events, list):
        return events
    return [
        e for e in events if not (isinstance(e, dict) and e.get("type") == CITATIONS_EVENT)
    ]


def load_orchestration_session_units(prior_runs: list[Any]) -> dict[str, dict[str, Any]]:
    """Every unit earlier runs of an orchestration session stored, by key."""
    units: dict[str, dict[str, Any]] = {}
    for run in prior_runs:
        for unit in units_from_events(getattr(run, "events", None), cited_only=False):
            key = str(unit.get("key"))
            if key.isdigit():
                units[key] = {**unit, "key": key, "carried": True}
    return units
