"""The model behind the dashboard's assistant. See services/assistant_step.py.

    GET  /api/copilot/assistant/models   which models there are, and which have a key
    POST /api/copilot/assistant/step     one call of the model, as server-sent events

Both need the service role key, which only the dashboard's server sends.
"""

import json

from flask import Blueprint, Response, jsonify, request, stream_with_context

from ..auth import require_service_role
from ..services.assistant_step import (
    StepRefused,
    check_request,
    choose_model,
    list_models,
    run_step,
)

assistant_bp = Blueprint("assistant", __name__, url_prefix="/api/copilot/assistant")


@assistant_bp.route("/models", methods=["GET"])
@require_service_role
def models():
    return jsonify(list_models())


@assistant_bp.route("/step", methods=["POST"])
@require_service_role
def step():
    data = request.get_json(silent=True)
    try:
        messages, tools = check_request(data)
        model = choose_model(data.get("model"))
    except StepRefused as refused:
        return jsonify({"error": str(refused), "code": refused.code}), refused.status

    def events():
        for event in run_step(model, messages, tools):
            yield f"data: {json.dumps(event)}\n\n"

    return Response(
        stream_with_context(events()),
        mimetype="text/event-stream",
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
    )
