"""Binds the provider keys of a run request to the run. Part of Socket.

``@with_run_provider_keys`` goes on the run endpoints. It reads
``provider_keys`` from the body, binds them while the endpoint works, also while
a streamed response is being read, and takes them out of everything the endpoint
sends. See services/run_provider_keys.py for what the keys may and may not do.
"""

from __future__ import annotations

import logging
from collections.abc import Iterable, Iterator
from functools import wraps

from flask import jsonify, make_response, request
from sqlalchemy import event
from sqlalchemy.engine import Engine

from ..auth import is_service_role_request
from .run_provider_keys import (
    get_run_provider_keys,
    parse_run_provider_keys,
    redact,
    redact_statement_values,
    run_provider_keys,
)


class BoundStream:
    """A response body whose every step runs with the keys bound."""

    def __init__(self, body: Iterable, keys: dict[str, str]):
        self._body = body
        self._iterator: Iterator = iter(body)
        self._keys = keys

    def __iter__(self) -> BoundStream:
        return self

    def __next__(self):
        with run_provider_keys(self._keys):
            chunk = next(self._iterator)
        if isinstance(chunk, bytes):
            return redact(chunk.decode("utf-8", "surrogateescape"), self._keys).encode(
                "utf-8", "surrogateescape"
            )
        return redact(chunk, self._keys)

    def close(self) -> None:
        # Closing early hands the run to a thread that finishes it with a copy
        # of this context, so the keys have to be bound here too.
        close = getattr(self._body, "close", None)
        if close is not None:
            with run_provider_keys(self._keys):
                close()


def with_run_provider_keys(view):
    @wraps(view)
    def wrapper(*args, **kwargs):
        data = request.get_json(silent=True)
        if not isinstance(data, dict) or data.get("provider_keys") is None:
            return view(*args, **kwargs)
        if not is_service_role_request():
            # The endpoint refuses an end user's keys itself; an empty value,
            # which it would let pass, is refused here.
            if not data["provider_keys"]:
                return jsonify({"error": "provider_keys needs the service role key"}), 403
            return view(*args, **kwargs)
        keys, error = parse_run_provider_keys(data)
        if error:
            return jsonify({"error": error}), 400
        with run_provider_keys(keys):
            response = make_response(view(*args, **kwargs))
        if response.is_streamed:
            response.response = BoundStream(response.response, keys)
        else:
            response.set_data(redact(response.get_data(as_text=True), keys))
        return response

    return wrapper


def install_redaction() -> None:
    """Keep the keys of a run out of its log lines and out of the database."""
    _install_log_redaction()
    if not event.contains(Engine, "before_cursor_execute", _redact_statement):
        event.listen(Engine, "before_cursor_execute", _redact_statement, retval=True)


def _redact_statement(_conn, _cursor, statement, parameters, _context, _executemany):
    # Every table a run writes: its events, errors, retrievals and messages.
    return statement, redact_statement_values(parameters)


def _install_log_redaction() -> None:
    """Take a run's provider keys out of every log line written during the run.

    Works on the record itself, so it holds for every logger and handler, and
    for the text of a traceback. Records written outside a run with keys are
    not touched.
    """
    previous = logging.getLogRecordFactory()
    if getattr(previous, "_socket_redacts", False):
        return

    def factory(*args, **kwargs):
        record = previous(*args, **kwargs)
        keys = get_run_provider_keys()
        if keys:
            try:
                message = record.getMessage()
            except Exception:
                message = str(record.msg)
            record.msg, record.args = redact(message, keys), None
            if record.exc_info and record.exc_info[0]:
                record.exc_text = redact(
                    logging.Formatter().formatException(record.exc_info), keys
                )
                # Handlers that format the exception again would print it as it is.
                record.exc_info = None
        return record

    factory._socket_redacts = True
    logging.setLogRecordFactory(factory)
