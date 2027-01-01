"""The five models the 1.114.2 bump dropped or zeroed get a known price again from our side. See
``agentic_project_service._litellm_compat.register_fallback_prices``.

The OSS build ships only ``NoopBillingAdapter``; ``billing_port.check_balance`` is a no-op here, and
nothing in this repo acts on a price. What these tests pin is the part the bump broke and our side
owns: that each model resolves to a non-zero per-token price on 1.114.2, that a real litellm price
always wins over our fallback, and that the cost the billing port is handed is non-zero for a priced
model and zero for one litellm cannot price — the exact split ``main.py``'s boot check logs and the
CHANGES line notes.
"""

from __future__ import annotations

import litellm
import pytest

from agentic_project_service._litellm_compat import _FALLBACK_MODEL_COST, register_fallback_prices
from agentic_project_service.services import billing_port
from tests.support.billing import RecordingBillingAdapter

# Importing the package already ran register_fallback_prices() once; call it again so the test does
# not depend on import order, and to exercise idempotency.
register_fallback_prices()

FIVE = sorted(_FALLBACK_MODEL_COST)


@pytest.mark.parametrize("model", FIVE)
def test_each_bumped_model_has_a_price_on_1_114_2(model):
    """get_model_info resolves a non-zero input price for each of the five."""
    info = litellm.get_model_info(model)
    assert info and info.get("input_cost_per_token"), f"{model} has no input price"
    assert info.get("output_cost_per_token"), f"{model} has no output price"


@pytest.mark.parametrize("model", FIVE)
def test_each_bumped_model_costs_more_than_zero(model):
    """A real call's worth of tokens resolves to a cost above zero."""
    prompt_cost, completion_cost = litellm.cost_per_token(
        model=model, prompt_tokens=1000, completion_tokens=500
    )
    assert prompt_cost > 0, f"{model} prompt tokens cost nothing"
    assert completion_cost > 0, f"{model} completion tokens cost nothing"


def test_registration_is_idempotent():
    """Calling it again changes nothing — the models stay priced."""
    register_fallback_prices()
    for model in FIVE:
        assert litellm.get_model_info(model).get("input_cost_per_token")


def test_a_real_litellm_price_wins_over_the_fallback():
    """When the installed litellm already prices a model, its price is kept, not overwritten.

    Stand in for 'a later litellm prices it' by registering a price litellm's own way, then run the
    fallback again: it must see the existing price and leave it.
    """
    model = "claude-opus-4-20250514"
    real_price = 9.9e-04  # deliberately unlike the fallback's 1.5e-05
    original = dict(litellm.get_model_info(model))
    litellm.register_model(
        {
            model: {
                "input_cost_per_token": real_price,
                "output_cost_per_token": 1e-03,
                "litellm_provider": "anthropic",
                "mode": "chat",
            }
        }
    )
    try:
        register_fallback_prices()
        assert litellm.get_model_info(model)["input_cost_per_token"] == real_price
    finally:
        litellm.register_model({model: original})


def test_the_billing_port_is_handed_a_cost_for_a_priced_model_and_zero_for_an_unpriced_one():
    """What a billing adapter receives depends on whether litellm has a price.

    Socket's OSS build ships only ``NoopBillingAdapter``; this drives ``billing.check_balance`` with
    a recording double standing in for a cloud adapter. A model the fallback priced produces a
    positive estimate the port is handed (here the double refuses on any positive cost, the shape of
    'no budget left'); a hand-typed model litellm cannot price produces zero, which the port is
    handed as free. That split is why the fallback matters, and why a model litellm never prices
    still resolves to zero.
    """

    def estimate_credits(model: str) -> int:
        # Cost of a representative call, rounded up to whole credits. An un-priced model litellm
        # cannot map raises, which production swallows as zero — mirror that here.
        import math

        try:
            prompt_cost, completion_cost = litellm.cost_per_token(
                model=model, prompt_tokens=1000, completion_tokens=500
            )
        except Exception:
            return 0
        return math.ceil((prompt_cost + completion_cost) * 1000)

    priced = estimate_credits("claude-opus-4-20250514")
    assert priced > 0

    unknown = "openrouter/made-up/never-priced-xyz"
    assert estimate_credits(unknown) == 0

    over_budget = RecordingBillingAdapter(raise_402=True)
    original = billing_port._adapter
    billing_port._adapter = over_budget
    try:
        # A priced model reaches the port with a real cost; this double refuses a positive cost.
        with pytest.raises(Exception) as caught:
            billing_port.check_balance(estimated_cost=priced)
        assert getattr(caught.value, "code", None) == 402

        # An un-priced model reaches the port as zero; there is nothing for an adapter to act on.
        passes = RecordingBillingAdapter()
        billing_port._adapter = passes
        billing_port.check_balance(estimated_cost=estimate_credits(unknown))
        assert passes.balance_checks == [0]
    finally:
        billing_port._adapter = original
