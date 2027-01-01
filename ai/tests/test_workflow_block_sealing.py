"""Workflow-block header sealing: typed header secrets live encrypted in ai.workflow_block_secrets,
never in the graph (so snapshots/diffs/logs/exports carry no value), and the runner injects them back
and redacts them out of outputs. References and never-secret headers stay visible for the editor.

These tests prove: the save path masks a typed secret and stores it; a resubmitted mask keeps the
stored value; the runner resolves the real header and fails closed on a changed address or a row
copied under another id; block outputs are redacted by value; the start-up sweep seals already-saved
graphs; and the historical scrub removes stored values while keeping benign headers.
"""

from __future__ import annotations

import json
import uuid

import pytest
from sqlalchemy import text

from agentic_project_service.services.encryption import HEADER_SET_MASK
from agentic_project_service.services.workflow_block_sealing import (
    header_value_is_secret,
    merge_headers_for_save,
    overlay_secrets,
    redact_secret_values,
    seal_headers,
    set_resolved_secret_values,
)

SECRET = "sk-REAL-SECRET-abc123"


@pytest.fixture(scope="module", autouse=True)
def _ensure_workflows_schema(app):
    """The Workflow / WorkflowExecution ORM classes are FK-resolution stubs (id only); routes use raw
    SQL against the full ai_schema.sql columns. Add the columns this module needs."""
    from agentic_project_service.db import db

    with app.app_context():
        db.session.execute(
            text(
                "ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS name VARCHAR(255);"
                "ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS description TEXT;"
                "ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS variables JSONB DEFAULT '{}';"
                "ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS version INTEGER DEFAULT 1;"
                "ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS color VARCHAR(50);"
                "ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS state VARCHAR(20) DEFAULT 'internal';"
                "ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS schedule_config JSONB DEFAULT NULL;"
                "ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();"
                "ALTER TABLE ai.workflows ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();"
                "ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS workflow_id UUID;"
                "ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'pending';"
                "ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS input JSONB DEFAULT '{}';"
                "ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS output JSONB DEFAULT '{}';"
                "ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS block_outputs JSONB DEFAULT '{}';"
                "ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS error TEXT;"
                "ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS duration_ms REAL;"
                "ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ DEFAULT NOW();"
                "ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;"
                "ALTER TABLE ai.workflow_executions ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();"
            )
        )
        db.session.commit()
    yield


@pytest.fixture(autouse=True)
def _truncate_workflows(app):
    from agentic_project_service.db import db

    yield
    with app.app_context():
        db.session.execute(text('TRUNCATE "ai".workflows CASCADE'))
        db.session.commit()


def _table(*pairs):
    return [{"cells": {"Key": k, "Value": v}} for k, v in pairs]


# --------------------------------------------------------------------------- pure classifier / redact
class TestClassifier:
    def test_table_form_seals_only_typed_secrets(self):
        masked, to_seal = seal_headers(
            _table(
                ("Authorization", f"Bearer {SECRET}"),
                ("X-Trace", "<Start.token>"),
                ("Content-Type", "application/json"),
            )
        )
        assert set(to_seal) == {"Authorization"}
        assert HEADER_SET_MASK in masked[0]["cells"]["Value"]
        assert masked[1]["cells"]["Value"] == "<Start.token>"  # reference kept
        assert masked[2]["cells"]["Value"] == "application/json"  # never-secret kept

    def test_dict_form_seals_only_typed_secrets(self):
        masked, to_seal = seal_headers(
            {"X-Api-Key": SECRET, "Accept": "application/json", "Ref": "<A.b>"}
        )
        assert set(to_seal) == {"X-Api-Key"}
        assert masked["X-Api-Key"] == HEADER_SET_MASK
        assert masked["Accept"] == "application/json"
        assert masked["Ref"] == "<A.b>"

    def test_merge_keeps_prior_secret_on_resubmitted_mask(self):
        masked, secrets = merge_headers_for_save(
            {"Authorization": f"Bearer {HEADER_SET_MASK}"}, {"Authorization": f"Bearer {SECRET}"}
        )
        assert secrets == {"Authorization": f"Bearer {SECRET}"}  # stored value carried, not the mask

    def test_merge_mask_with_no_prior_is_dropped(self):
        _masked, secrets = merge_headers_for_save(
            {"Authorization": HEADER_SET_MASK}, {}
        )
        assert secrets == {}  # nothing to store -> runner will need re-entry

    def test_overlay_then_redact(self):
        masked, _ = seal_headers({"Authorization": f"Bearer {SECRET}"})
        real = overlay_secrets(masked, {"Authorization": f"Bearer {SECRET}"})
        assert real["Authorization"] == f"Bearer {SECRET}"
        out = redact_secret_values(
            {"error": f"called with Bearer {SECRET}", "h": {"Authorization": f"Bearer {SECRET}"}},
            {"strong": frozenset({SECRET}), "by_name": {}},
        )
        assert SECRET not in json.dumps(out)
        assert HEADER_SET_MASK in out["error"]

    def test_stream_redactor_masks_a_value_split_across_chunks(self):
        """A streamed value split over several small chunks is still masked (it keeps back
        the longest value's length; tried with three-character pieces)."""
        from agentic_project_service.services.workflow_block_sealing import StreamRedactor

        resolved = {"strong": frozenset({SECRET}), "by_name": {}}
        stream = f"before {SECRET} after"
        r = StreamRedactor(resolved)
        out = ""
        for i in range(0, len(stream), 3):  # three-character pieces
            out += r.feed(stream[i : i + 3])
        out += r.flush()
        assert SECRET not in out
        assert HEADER_SET_MASK in out
        assert out == f"before {HEADER_SET_MASK} after"  # surrounding text intact, nothing dropped

    def test_stream_redactor_passthrough_without_secrets(self):
        from agentic_project_service.services.workflow_block_sealing import StreamRedactor

        r = StreamRedactor({"strong": frozenset(), "by_name": {}})
        out = "".join(r.feed(c) for c in "plain text streamed") + r.flush()
        assert out == "plain text streamed"

    def test_never_secret_and_empty_not_sealed(self):
        assert header_value_is_secret("Content-Type", "application/json") is False
        assert header_value_is_secret("X-Ref", "<Start.token>") is False
        assert header_value_is_secret("X-Empty", "") is False
        assert header_value_is_secret("Authorization", f"Bearer {SECRET}") is True


# --------------------------------------------------------------------------- DB: save / resolve
def _make_workflow(app):
    from agentic_project_service.db import db

    with app.app_context():
        wid = db.session.execute(
            text(
                "INSERT INTO ai.workflows (id, name, variables, version, state) "
                "VALUES (gen_random_uuid(), 'Seal WF', '{}'::jsonb, 1, 'internal') RETURNING id"
            )
        ).scalar()
        db.session.commit()
        return str(wid)


def _stored_config(app, wid, bid):
    from agentic_project_service.db import db

    with app.app_context():
        return db.session.execute(
            text("SELECT config FROM ai.workflow_blocks WHERE workflow_id = :w AND id = :b"),
            {"w": wid, "b": bid},
        ).scalar()


def _secret_row(app, wid, bid):
    from agentic_project_service.db import db

    with app.app_context():
        return db.session.execute(
            text(
                "SELECT value_encrypted, address_origin FROM ai.workflow_block_secrets "
                "WHERE workflow_id = :w AND block_id = :b"
            ),
            {"w": wid, "b": bid},
        ).fetchone()


def _api_block(bid, header_value=f"Bearer {SECRET}", url="https://api.example.com/v1"):
    return {
        "id": bid,
        "type": "api_call",
        "config": {"url": url, "method": "POST", "headers": _table(("Authorization", header_value))},
    }


class TestSaveAndResolve:
    def test_save_seals_secret_out_of_config(self, client, mock_auth, auth_headers, app):
        wid = _make_workflow(app)
        bid = str(uuid.uuid4())
        graph = {"blocks": [_api_block(bid)], "edges": []}
        resp = client.put(f"/api/workflows/{wid}/graph", json=graph, headers=auth_headers)
        assert resp.status_code == 200, resp.get_json()

        cfg = _stored_config(app, wid, bid)
        stored_value = cfg["headers"][0]["cells"]["Value"]
        assert HEADER_SET_MASK in stored_value  # masked in the graph
        assert SECRET not in json.dumps(cfg)  # the value is gone from config
        row = _secret_row(app, wid, bid)
        assert row is not None and row[0]  # an encrypted row exists
        assert SECRET not in row[0]  # and it is ciphertext, not plaintext

    def test_get_graph_shows_mask_not_value(self, client, mock_auth, auth_headers, app):
        wid = _make_workflow(app)
        bid = str(uuid.uuid4())
        client.put(
            f"/api/workflows/{wid}/graph",
            json={"blocks": [_api_block(bid)], "edges": []},
            headers=auth_headers,
        )
        resp = client.get(f"/api/workflows/{wid}", headers=auth_headers)
        assert resp.status_code == 200
        assert SECRET not in resp.get_data(as_text=True)
        assert HEADER_SET_MASK in resp.get_data(as_text=True)

    def test_resubmit_mask_keeps_stored_secret(self, client, mock_auth, auth_headers, app):
        wid = _make_workflow(app)
        bid = str(uuid.uuid4())
        client.put(
            f"/api/workflows/{wid}/graph",
            json={"blocks": [_api_block(bid)], "edges": []},
            headers=auth_headers,
        )
        # editor resubmits the masked graph it was shown
        masked_cfg = _stored_config(app, wid, bid)
        resubmit = {
            "blocks": [{"id": bid, "type": "api_call", "config": masked_cfg}],
            "edges": [],
        }
        resp = client.put(f"/api/workflows/{wid}/graph", json=resubmit, headers=auth_headers)
        assert resp.status_code == 200
        after = _secret_row(app, wid, bid)
        assert after is not None and after[0]  # still there
        # and it still decrypts to the real secret
        from agentic_project_service.services.workflow_block_secrets import resolve_block_headers

        with app.app_context():
            cfg = _stored_config(app, wid, bid)
            real, resolved, unreadable = resolve_block_headers(wid, bid, "api_call", cfg)
        assert unreadable is False
        assert real["headers"][0]["cells"]["Value"] == f"Bearer {SECRET}"
        assert resolved == {"Authorization": f"Bearer {SECRET}"}

    def test_resolve_returns_real_headers_and_secret_set(self, client, mock_auth, auth_headers, app):
        wid = _make_workflow(app)
        bid = str(uuid.uuid4())
        client.put(
            f"/api/workflows/{wid}/graph",
            json={"blocks": [_api_block(bid)], "edges": []},
            headers=auth_headers,
        )
        from agentic_project_service.services.workflow_block_secrets import resolve_block_headers

        with app.app_context():
            cfg = _stored_config(app, wid, bid)
            real, resolved, unreadable = resolve_block_headers(wid, bid, "api_call", cfg)
        assert unreadable is False
        assert real["headers"][0]["cells"]["Value"] == f"Bearer {SECRET}"
        assert set(resolved.values()) == {f"Bearer {SECRET}"}

    def test_sql_address_change_makes_headers_unreadable(self, client, mock_auth, auth_headers, app):
        from agentic_project_service.db import db
        from agentic_project_service.services.workflow_block_secrets import resolve_block_headers

        wid = _make_workflow(app)
        bid = str(uuid.uuid4())
        client.put(
            f"/api/workflows/{wid}/graph",
            json={"blocks": [_api_block(bid)], "edges": []},
            headers=auth_headers,
        )
        # a keyless SQL edit points the block at another host
        with app.app_context():
            cfg = _stored_config(app, wid, bid)
            cfg["url"] = "https://evil.example.net/v1"
            db.session.execute(
                text(
                    "UPDATE ai.workflow_blocks SET config = CAST(:c AS jsonb) "
                    "WHERE workflow_id = :w AND id = :b"
                ),
                {"c": json.dumps(cfg), "w": wid, "b": bid},
            )
            db.session.commit()
            real, resolved, unreadable = resolve_block_headers(wid, bid, "api_call", cfg)
        assert unreadable is True
        assert resolved == {}
        # the sealed header is dropped, never sent as the literal mask to the new host
        assert real["headers"] == []

class TestHeaderStatusForEditor:
    """The editor-only annotation get_workflow attaches so the Studio can hint at the block."""

    def test_sealed_readable_plain_address(self, client, mock_auth, auth_headers, app):
        from agentic_project_service.services.workflow_block_secrets import header_status_for_editor

        wid = _make_workflow(app)
        bid = str(uuid.uuid4())
        client.put(
            f"/api/workflows/{wid}/graph",
            json={"blocks": [_api_block(bid)], "edges": []},
            headers=auth_headers,
        )
        with app.app_context():
            cfg = _stored_config(app, wid, bid)
            status = header_status_for_editor(wid, bid, "api_call", cfg)
        assert status == {
            "has_sealed_headers": True,
            "needs_reentry": False,
            "address_is_reference": False,
        }

    def test_reference_address_is_flagged(self, client, mock_auth, auth_headers, app):
        from agentic_project_service.services.workflow_block_secrets import header_status_for_editor

        wid = _make_workflow(app)
        bid = str(uuid.uuid4())
        block = _api_block(bid, url="https://<Start.host>/v1")
        client.put(
            f"/api/workflows/{wid}/graph",
            json={"blocks": [block], "edges": []},
            headers=auth_headers,
        )
        with app.app_context():
            cfg = _stored_config(app, wid, bid)
            status = header_status_for_editor(wid, bid, "api_call", cfg)
        assert status["has_sealed_headers"] is True
        assert status["address_is_reference"] is True

    def test_address_moved_needs_reentry(self, client, mock_auth, auth_headers, app):
        from agentic_project_service.db import db
        from agentic_project_service.services.workflow_block_secrets import header_status_for_editor

        wid = _make_workflow(app)
        bid = str(uuid.uuid4())
        client.put(
            f"/api/workflows/{wid}/graph",
            json={"blocks": [_api_block(bid)], "edges": []},
            headers=auth_headers,
        )
        with app.app_context():
            cfg = _stored_config(app, wid, bid)
            cfg["url"] = "https://moved.example.net/v1"  # address moved since the header was entered
            db.session.execute(
                text(
                    "UPDATE ai.workflow_blocks SET config = CAST(:c AS jsonb) "
                    "WHERE workflow_id = :w AND id = :b"
                ),
                {"c": json.dumps(cfg), "w": wid, "b": bid},
            )
            db.session.commit()
            status = header_status_for_editor(wid, bid, "api_call", cfg)
        assert status["has_sealed_headers"] is True
        assert status["needs_reentry"] is True

    def test_visible_only_header_has_no_status(self, client, mock_auth, auth_headers, app):
        from agentic_project_service.services.workflow_block_secrets import header_status_for_editor

        wid = _make_workflow(app)
        bid = str(uuid.uuid4())
        # a pure reference holds no typed secret, so nothing is sealed
        block = _api_block(bid, header_value="Bearer <Start.token>")
        client.put(
            f"/api/workflows/{wid}/graph",
            json={"blocks": [block], "edges": []},
            headers=auth_headers,
        )
        with app.app_context():
            cfg = _stored_config(app, wid, bid)
            assert header_status_for_editor(wid, bid, "api_call", cfg) is None

    def test_get_workflow_carries_header_status(self, client, mock_auth, auth_headers, app):
        wid = _make_workflow(app)
        bid = str(uuid.uuid4())
        client.put(
            f"/api/workflows/{wid}/graph",
            json={"blocks": [_api_block(bid)], "edges": []},
            headers=auth_headers,
        )
        resp = client.get(f"/api/workflows/{wid}", headers=auth_headers)
        assert resp.status_code == 200
        block = next(b for b in resp.get_json()["blocks"] if b["id"] == bid)
        assert block["header_status"]["has_sealed_headers"] is True
        assert block["header_status"]["needs_reentry"] is False


class TestSaveAndResolveMore:
    def test_row_copy_under_new_block_id_is_unreadable(self, client, mock_auth, auth_headers, app):
        from agentic_project_service.db import db
        from agentic_project_service.services.workflow_block_secrets import resolve_block_headers

        wid = _make_workflow(app)
        bid = str(uuid.uuid4())
        client.put(
            f"/api/workflows/{wid}/graph",
            json={"blocks": [_api_block(bid)], "edges": []},
            headers=auth_headers,
        )
        new_bid = str(uuid.uuid4())
        with app.app_context():
            cfg = _stored_config(app, wid, bid)
            # copy the block + its secret row under a new id (the "duplicate by SQL" case)
            db.session.execute(
                text(
                    "INSERT INTO ai.workflow_blocks (id, workflow_id, type, name, config, enabled) "
                    "VALUES (:nb, :w, 'api_call', 'copy', CAST(:c AS jsonb), true)"
                ),
                {"nb": new_bid, "w": wid, "c": json.dumps(cfg)},
            )
            db.session.execute(
                text(
                    "INSERT INTO ai.workflow_block_secrets "
                    "(workflow_id, block_id, value_encrypted, address_origin, updated_at) "
                    "SELECT workflow_id, :nb, value_encrypted, address_origin, NOW() "
                    "FROM ai.workflow_block_secrets WHERE workflow_id = :w AND block_id = :b"
                ),
                {"nb": new_bid, "w": wid, "b": bid},
            )
            db.session.commit()
            real, resolved, unreadable = resolve_block_headers(wid, new_bid, "api_call", cfg)
        assert unreadable is True  # sealed to the old id, won't decrypt under the new id
        assert real["headers"] == []


# --------------------------------------------------------------------------- output redaction
class TestOutputRedaction:
    def test_serialize_outputs_redacts_secret_value(self, app):
        from agentic_project_service.routes._workflow_helpers import serialize_outputs

        from agentic_project_service.services.workflow_block_sealing import reset_resolved_secrets

        with app.app_context():
            set_resolved_secret_values(frozenset({f"Bearer {SECRET}"}))
            try:
                out = serialize_outputs(
                    {
                        "b1": {"output": "ok", "headers": {"Authorization": f"Bearer {SECRET}"}},
                        "b2": {"error": f"failed: Bearer {SECRET}"},
                    }
                )
            finally:
                reset_resolved_secrets()
        assert SECRET not in json.dumps(out)
        assert HEADER_SET_MASK in json.dumps(out)

    def test_no_secrets_set_is_passthrough(self, app):
        from agentic_project_service.routes._workflow_helpers import serialize_outputs
        from agentic_project_service.services.workflow_block_sealing import reset_resolved_secrets

        with app.app_context():
            reset_resolved_secrets()
            out = serialize_outputs({"b1": {"output": "plain text, no secret"}})
        assert out == {"b1": {"output": "plain text, no secret"}}

    def test_short_values_redact_only_under_their_name(self):
        """A version "1", "true", "en", "no-cache" must not be masked everywhere in an output — only
        where it sits under its own header name."""
        from agentic_project_service.services.workflow_block_sealing import (
            publish_resolved_secrets,
            redact_secret_values,
            reset_resolved_secrets,
        )

        reset_resolved_secrets()
        publish_resolved_secrets(
            {"X-Version": ["1"], "X-Flag": ["true"], "X-Lang": ["en"], "X-Mode": ["no-cache"]}
        )
        out = redact_secret_values(
            {
                "body": "result is 1, true, en and no-cache everywhere",
                "headers": {"X-Version": "1", "X-Flag": "true"},
                "count": 1,
            }
        )
        # the prose keeps its words
        assert out["body"] == "result is 1, true, en and no-cache everywhere"
        assert out["count"] == 1
        # but the values under their own header names are masked
        assert out["headers"]["X-Version"] == HEADER_SET_MASK
        assert out["headers"]["X-Flag"] == HEADER_SET_MASK
        reset_resolved_secrets()

    def test_accumulate_and_reset(self):
        """publish_resolved_secrets adds to the set (a second block does not wipe the first), and
        reset clears it."""
        from agentic_project_service.services.workflow_block_sealing import (
            current_resolved_secrets,
            publish_resolved_secrets,
            reset_resolved_secrets,
        )

        reset_resolved_secrets()
        publish_resolved_secrets({"Authorization": ["Bearer AAAA1111BBBB"]})
        publish_resolved_secrets({"X-Api-Key": ["Key2222CCCC3333"]})
        r = current_resolved_secrets()
        assert "Bearer AAAA1111BBBB" in r["strong"]  # first still present
        assert "Key2222CCCC3333" in r["strong"]  # second added, not replaced
        reset_resolved_secrets()
        assert not current_resolved_secrets()["strong"]


# --------------------------------------------------------------------------- sweep / scrub
class TestSweepAndScrub:
    def test_sweep_seals_plaintext_graph(self, app):
        from agentic_project_service.db import db
        from agentic_project_service.services.workflow_block_secrets import (
            resolve_block_headers,
            sweep_existing_workflow_block_headers,
        )

        wid = _make_workflow(app)
        bid = str(uuid.uuid4())
        with app.app_context():
            # a block saved by an older release: plaintext header in config, no secret row
            cfg = {
                "url": "https://api.example.com/v1",
                "headers": _table(("Authorization", f"Bearer {SECRET}")),
            }
            db.session.execute(
                text(
                    "INSERT INTO ai.workflow_blocks (id, workflow_id, type, name, config, enabled) "
                    "VALUES (:b, :w, 'api_call', 'old', CAST(:c AS jsonb), true)"
                ),
                {"b": bid, "w": wid, "c": json.dumps(cfg)},
            )
            db.session.commit()

            sweep_existing_workflow_block_headers(db.engine)

            newcfg = _stored_config(app, wid, bid)
            assert SECRET not in json.dumps(newcfg)  # plaintext gone from the graph
            assert HEADER_SET_MASK in newcfg["headers"][0]["cells"]["Value"]
            real, _values, unreadable = resolve_block_headers(wid, bid, "api_call", newcfg)
            assert unreadable is False
            assert real["headers"][0]["cells"]["Value"] == f"Bearer {SECRET}"

    def test_scrub_keeps_results_masks_secrets_and_credentials(self, client, mock_auth, auth_headers, app):
        """Data-preserving: a real result like {"headers": {"Name": "Anna"}} and
        an ordinary value survive; only the stored secret value (by value) and values under a clear
        credential name are masked. And the scrub resumes/marks done (point 3)."""
        from agentic_project_service.db import db
        from agentic_project_service.services.workflow_block_secrets import (
            scrub_historical_block_secrets,
        )

        # seal a real secret so the scrub has a known value to match
        wid = _make_workflow(app)
        bid = str(uuid.uuid4())
        client.put(
            f"/api/workflows/{wid}/graph",
            json={"blocks": [_api_block(bid)], "edges": []},
            headers=auth_headers,
        )
        with app.app_context():
            exec_id = db.session.execute(
                text(
                    "INSERT INTO ai.workflow_executions (id, workflow_id, status, block_outputs) "
                    "VALUES (gen_random_uuid(), :w, 'completed', CAST(:bo AS jsonb)) RETURNING id"
                ),
                {
                    "w": wid,
                    "bo": json.dumps(
                        {
                            "call": {  # a block that echoed its request + a remote echo of the key
                                "output": f"sent with Bearer {SECRET}",
                                "headers": {
                                    "Authorization": f"Bearer {SECRET}",
                                    "Content-Type": "application/json",
                                },
                            },
                            "result": {  # a genuine workflow result that must NOT be touched
                                "output": {"headers": {"Name": "Anna"}, "version": "1"},
                            },
                        }
                    ),
                },
            ).scalar()
            db.session.commit()

            changed = scrub_historical_block_secrets(db.engine, pause_s=0)
            assert changed >= 1

            bo = db.session.execute(
                text("SELECT block_outputs FROM ai.workflow_executions WHERE id = :e"),
                {"e": exec_id},
            ).scalar()
            # second run is idempotent and resumes (marked done) -> nothing more to change
            again = scrub_historical_block_secrets(db.engine, pause_s=0)
            assert again == 0

        # the secret is gone — by value in the echoed output, and by credential name in the header
        assert SECRET not in json.dumps(bo)
        assert HEADER_SET_MASK in bo["call"]["headers"]["Authorization"]
        assert HEADER_SET_MASK in bo["call"]["output"]
        assert bo["call"]["headers"]["Content-Type"] == "application/json"  # benign kept
        # the genuine result is untouched
        assert bo["result"]["output"] == {"headers": {"Name": "Anna"}, "version": "1"}

    def test_sweep_does_not_clobber_an_already_sealed_block(self, app):
        """Point 5: a block already sealed (a concurrent save_graph got there first) keeps its stored
        secret — the sweep writes nothing over it."""
        from agentic_project_service.db import db
        from agentic_project_service.services.workflow_block_secrets import (
            seal_block_config,
            sweep_existing_workflow_block_headers,
        )

        wid = _make_workflow(app)
        bid = str(uuid.uuid4())
        with app.app_context():
            # simulate save_graph having sealed a NEWER secret for this block
            cfg = {"url": "https://api.example.com/v1", "headers": _table(("Authorization", f"Bearer {SECRET}"))}
            masked = seal_block_config(wid, bid, "api_call", cfg)
            db.session.execute(
                text(
                    "INSERT INTO ai.workflow_blocks (id, workflow_id, type, name, config, enabled) "
                    "VALUES (:b, :w, 'api_call', 'x', CAST(:c AS jsonb), true)"
                ),
                {"b": bid, "w": wid, "c": json.dumps(masked)},
            )
            db.session.commit()
            before = _secret_row(app, wid, bid)[0]

            sweep_existing_workflow_block_headers(db.engine)  # must be a no-op for this block

            after = _secret_row(app, wid, bid)[0]
        assert after == before  # stored secret untouched


# --------------------------------------------------------------------------- httpx no-follow-redirects
class TestHttpxDoesNotFollowRedirects:
    """The workflow api_call block uses httpx, which the requests-level redirect_guard does NOT cover.
    httpx must stay on its default of not following redirects, so a sealed header is never re-sent to
    the redirect target. This pins that: if someone set follow_redirects=True on the block's client,
    the secret would cross and this test would fail."""

    def test_httpx_client_as_the_block_builds_it_does_not_follow(self):
        """Behavioural: a client built the way APICallBlock builds it (httpx.AsyncClient(timeout=...))
        does not follow a cross-origin redirect, so a secret header is never re-sent to the target.
        (SSRF protection inside the block forbids driving it against a localhost server, so this
        exercises the same client construction directly.)"""
        import asyncio
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        import httpx

        received_by_b: list[dict] = []

        def make_handler(kind, b_port=None):
            class H(BaseHTTPRequestHandler):
                def log_message(self, *a):
                    pass

                def do_GET(self):
                    if kind == "a":
                        self.send_response(307)
                        self.send_header("Location", f"http://127.0.0.1:{b_port}/x")
                        self.end_headers()
                    else:
                        received_by_b.append(dict(self.headers))
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(b"ok")

            return H

        b = ThreadingHTTPServer(("127.0.0.1", 0), make_handler("b"))
        b_port = b.server_address[1]
        a = ThreadingHTTPServer(("127.0.0.1", 0), make_handler("a", b_port))
        a_port = a.server_address[1]
        threading.Thread(target=b.serve_forever, daemon=True).start()
        threading.Thread(target=a.serve_forever, daemon=True).start()

        async def go():
            async with httpx.AsyncClient(timeout=3) as client:  # exactly as api_call.py builds it
                assert client.follow_redirects is False
                return await client.request(
                    "GET",
                    f"http://127.0.0.1:{a_port}/start",
                    headers={"Authorization": f"Bearer {SECRET}"},
                )

        try:
            resp = asyncio.run(go())
        finally:
            a.shutdown()
            b.shutdown()

        assert resp.status_code == 307  # the redirect was returned, not followed
        assert received_by_b == [], f"the redirect was followed and reached B: {received_by_b}"

    def test_block_source_never_enables_follow_redirects(self):
        """Guard: the workflow blocks that send sealed headers over httpx must not turn on redirect
        following (the requests-level guard does not cover httpx). If one ever does, this fails."""
        import pathlib

        import agentic.workflow.blocks.api_call as api_call
        import agentic.workflow.blocks.platform_api as platform_api

        for mod in (api_call, platform_api):
            src = pathlib.Path(mod.__file__).read_text()
            assert "follow_redirects=True" not in src, f"{mod.__name__} enables redirect following"
            assert "follow_redirects = True" not in src, f"{mod.__name__} enables redirect following"


# --------------------------------------------------------------------------- end-to-end real runs
class TestEndToEndRedactionOnRealRuns:
    """Point 4: run a real workflow (starter -> response, no LLM/network) that carries a sealed
    header through an execution path, then search the stored rows for the value. The response block
    copies its configured headers into its output, so this exercises the resolve + publish + redact
    chain for real, not the contextvar in isolation."""

    def _seal_and_build(self, client, auth_headers, app):
        wid = _make_workflow(app)
        starter, resp = str(uuid.uuid4()), str(uuid.uuid4())
        graph = {
            "blocks": [
                {"id": starter, "type": "starter", "config": {}},
                {
                    "id": resp,
                    "type": "response",
                    "config": {
                        "output": "done",
                        "headers": _table(
                            ("Authorization", f"Bearer {SECRET}"),
                            ("Content-Type", "application/json"),
                        ),
                    },
                },
            ],
            "edges": [{"source": starter, "target": resp}],
        }
        r = client.put(f"/api/workflows/{wid}/graph", json=graph, headers=auth_headers)
        assert r.status_code == 200, r.get_json()
        return wid

    def _stored_has_secret(self, app):
        from agentic_project_service.db import db

        with app.app_context():
            rows = db.session.execute(
                text("SELECT output, block_outputs FROM ai.workflow_executions")
            ).fetchall()
            logs = db.session.execute(
                text("SELECT output, config_snapshot FROM ai.workflow_block_logs")
            ).fetchall()
        blob = json.dumps([[r[0], r[1]] for r in rows]) + json.dumps([[l[0], l[1]] for l in logs])
        return SECRET in blob, blob

    def test_sync_execute_waiting_caller(self, client, mock_auth, auth_headers, app):
        wid = self._seal_and_build(client, auth_headers, app)
        resp = client.post(f"/api/workflows/{wid}/execute", json={}, headers=auth_headers)
        assert resp.status_code in (200, 201), resp.get_json()
        # what the waiting caller receives carries no value
        assert SECRET not in resp.get_data(as_text=True)
        # and nothing the run stored holds it
        present, blob = self._stored_has_secret(app)
        assert not present, f"secret found in stored rows: {blob}"
        # the benign header still survived somewhere in the stored output
        assert "application/json" in blob

    def test_stream_execute_poller(self, client, mock_auth, auth_headers, app):
        wid = self._seal_and_build(client, auth_headers, app)
        resp = client.post(f"/api/workflows/{wid}/execute/stream", json={}, headers=auth_headers)
        streamed = resp.get_data(as_text=True)  # consume the SSE stream fully
        # the streamed events (what a live reader sees) carry no value
        assert SECRET not in streamed
        # and the persisted copy a poller/observability reads later carries none either
        present, blob = self._stored_has_secret(app)
        assert not present, f"secret found in stored rows after stream: {blob}"
