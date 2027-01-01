"""The start-up scan that flags any model litellm has no known price for — picker models and every
saved model-setting value. See ``agentic_project_service.main._model_price_problem`` and the loop in
``create_app``. Here we pin the pure verdict the loop logs from; the loop itself is a guarded,
log-only diagnostic.
"""

from __future__ import annotations

import litellm
import pytest

import agentic_project_service  # noqa: F401 — import runs the shim + fallback registration
from agentic_project_service._litellm_compat import _FALLBACK_MODEL_COST, register_fallback_prices
from agentic_project_service.main import _model_price_problem

register_fallback_prices()


@pytest.mark.parametrize("model", sorted(_FALLBACK_MODEL_COST))
def test_the_five_are_priced_after_the_fallback(model):
    """Each bumped model has a known price again, so the scan passes it silently."""
    assert _model_price_problem(litellm, model) is None


def test_a_mappable_priced_model_passes():
    assert _model_price_problem(litellm, "gpt-4o") is None


def test_a_model_litellm_cannot_map_is_unknown():
    assert _model_price_problem(litellm, "openrouter/made-up/never-priced-xyz") == "unknown"


def test_a_mapped_model_with_no_price_is_missing_cost():
    class _ZeroPriceLitellm:
        @staticmethod
        def get_model_info(_model):
            return {"input_cost_per_token": 0, "litellm_provider": "x", "mode": "chat"}

    assert _model_price_problem(_ZeroPriceLitellm, "priced-at-zero") == "missing_cost"


def test_a_raising_litellm_is_unknown_not_an_error():
    class _RaisingLitellm:
        @staticmethod
        def get_model_info(_model):
            raise RuntimeError("boom")

    assert _model_price_problem(_RaisingLitellm, "anything") == "unknown"
