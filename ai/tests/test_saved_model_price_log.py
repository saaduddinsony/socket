"""The service names, at its start, the saved model settings that litellm has no price for."""

import logging

import litellm
from sqlalchemy import text

from agentic_project_service.db import db
from agentic_project_service.main import _log_saved_models_without_price

_NO_PRICE = "openrouter/made-up/never-priced-xyz"
_SAVE = text(
    "INSERT INTO ai.project_settings (key, value) VALUES (:key, :value) "
    "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"
)


def _logged(app, caplog, value):
    with app.app_context():
        db.session.execute(_SAVE, {"key": "AGENT_DEFAULT_MODEL", "value": value})
        db.session.commit()
    caplog.clear()
    with caplog.at_level(logging.ERROR):
        _log_saved_models_without_price(app, litellm)
    return [r.getMessage() for r in caplog.records if r.getMessage().startswith("boot_")]


def test_a_saved_name_without_a_price_is_logged_and_one_with_a_price_is_not(app, caplog):
    try:
        assert _logged(app, caplog, _NO_PRICE) == [
            f"boot_saved_model_unknown setting=AGENT_DEFAULT_MODEL model={_NO_PRICE}"
        ]
        assert _logged(app, caplog, "openrouter/moonshotai/kimi-k3") == []
    finally:
        with app.app_context():
            db.session.execute(text("DELETE FROM ai.project_settings"))
            db.session.commit()
