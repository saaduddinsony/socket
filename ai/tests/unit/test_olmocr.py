"""OlmOCR operator configuration and the SSRF gate.

Pure config logic + the address check; no network and no database (get_setting is patched).
"""

import pytest

from agentic_project_service.services import olmocr
from agentic_project_service.services.outbound import AddressNotAllowed


@pytest.fixture
def no_project_settings(monkeypatch):
    """A project with no OlmOCR overrides (get_setting returns '')."""
    monkeypatch.setattr(olmocr, "get_setting", lambda key: "")


def _settings(monkeypatch, mapping):
    monkeypatch.setattr(olmocr, "get_setting", lambda key: mapping.get(key, ""))


def test_off_until_an_endpoint_and_key_are_set(monkeypatch, no_project_settings):
    monkeypatch.delenv("OLMOCR_BASE_URL", raising=False)
    monkeypatch.delenv("OLMOCR_API_KEY", raising=False)
    assert olmocr.is_configured() is False
    with pytest.raises(olmocr.OlmOCRNotConfigured):
        olmocr.olmocr_target()


def test_endpoint_without_key_is_still_off(monkeypatch, no_project_settings):
    monkeypatch.setenv("OLMOCR_BASE_URL", "https://ocr.example.com/v1")
    monkeypatch.delenv("OLMOCR_API_KEY", raising=False)
    with pytest.raises(olmocr.OlmOCRNotConfigured):
        olmocr.olmocr_target()


def test_operator_configured(monkeypatch, no_project_settings):
    monkeypatch.setenv("OLMOCR_BASE_URL", "https://ocr.example.com/v1/")
    monkeypatch.setenv("OLMOCR_API_KEY", "op-key")
    assert olmocr.is_configured() is True
    base, key = olmocr.olmocr_target()
    assert base == "https://ocr.example.com/v1" and key == "op-key"


def test_a_project_endpoint_needs_its_own_key(monkeypatch):
    # Operator has their own endpoint+key; the project points somewhere else with no key of its own.
    monkeypatch.setenv("OLMOCR_BASE_URL", "https://ocr.example.com/v1")
    monkeypatch.setenv("OLMOCR_API_KEY", "op-key")
    _settings(monkeypatch, {"OLMOCR_BASE_URL": "https://other.example.com/v1"})
    with pytest.raises(olmocr.OlmOCRNotConfigured):
        olmocr.olmocr_target()


def test_the_operator_key_is_not_sent_to_a_project_endpoint(monkeypatch):
    monkeypatch.setenv("OLMOCR_BASE_URL", "https://ocr.example.com/v1")
    monkeypatch.setenv("OLMOCR_API_KEY", "op-key")
    _settings(
        monkeypatch,
        {"OLMOCR_BASE_URL": "https://other.example.com/v1", "OLMOCR_API_KEY_SELF": "proj-key"},
    )
    base, key = olmocr.olmocr_target()
    assert base == "https://other.example.com/v1" and key == "proj-key"


def test_check_base_refuses_a_metadata_address(monkeypatch):
    # The cloud metadata address is link-local and always refused, regardless of the private switch.
    with pytest.raises(AddressNotAllowed):
        olmocr.check_base("http://169.254.169.254/latest/meta-data/")


def test_check_base_refuses_a_non_http_scheme(monkeypatch):
    with pytest.raises(AddressNotAllowed):
        olmocr.check_base("file:///etc/passwd")


# --- the documented vLLM/OpenAI chat-completions contract ---------------------------------------


def test_strip_front_matter_removes_the_yaml_block():
    out = olmocr.strip_front_matter(
        "---\nprimary_language: en\nis_rotation_valid: True\nis_table: False\n---\nHello world.\n"
    )
    assert out == "Hello world."
    # No front matter: text is returned unchanged (trimmed).
    assert olmocr.strip_front_matter("Just text") == "Just text"


def test_model_name_default_and_override(monkeypatch, no_project_settings):
    monkeypatch.delenv("OLMOCR_MODEL", raising=False)
    assert olmocr.model_name() == "allenai/olmOCR-2-7B-1025-FP8"
    _settings(monkeypatch, {"OLMOCR_MODEL": "my-org/olmocr-local"})
    assert olmocr.model_name() == "my-org/olmocr-local"


def test_chat_url_is_openai_compatible():
    assert olmocr._chat_url("https://h/v1") == "https://h/v1/chat/completions"
    assert olmocr._chat_url("https://h") == "https://h/v1/chat/completions"
    assert olmocr._chat_url("https://h/v1/chat/completions") == "https://h/v1/chat/completions"


class _FakeResp:
    def __init__(self, payload):
        self._payload = payload

    def raise_for_status(self):
        return None

    def json(self):
        return self._payload


def test_extract_page_sends_one_image_and_returns_stripped_text(monkeypatch, no_project_settings):
    monkeypatch.setenv("OLMOCR_BASE_URL", "https://ocr.example.com/v1")
    monkeypatch.setenv("OLMOCR_API_KEY", "op-key")
    monkeypatch.setattr(olmocr, "check_base", lambda base: None)  # skip real DNS in a unit test

    captured = {}

    def fake_post(url, **kwargs):
        captured["url"] = url
        captured["json"] = kwargs.get("json")
        captured["headers"] = kwargs.get("headers")
        return _FakeResp(
            {
                "choices": [
                    {
                        "message": {
                            "content": "---\nprimary_language: en\nis_table: False\n---\nPage text here."
                        }
                    }
                ]
            }
        )

    monkeypatch.setattr(olmocr.outbound, "post", fake_post)

    text = olmocr.extract_page(b"\x89PNG fake-bytes", mime="image/png")

    assert text == "Page text here."  # front matter stripped
    assert captured["url"] == "https://ocr.example.com/v1/chat/completions"
    assert captured["headers"]["Authorization"] == "Bearer op-key"
    body = captured["json"]
    assert body["model"] == "allenai/olmOCR-2-7B-1025-FP8"
    assert body["temperature"] == 0.1
    # exactly one page image, inline as a base64 data URL, plus the instruction text
    content = body["messages"][0]["content"]
    images = [p for p in content if p["type"] == "image_url"]
    texts = [p for p in content if p["type"] == "text"]
    assert len(images) == 1
    assert images[0]["image_url"]["url"].startswith("data:image/png;base64,")
    assert "plain text representation of this document" in texts[0]["text"]


def test_extract_page_signals_token_limit_truncation(monkeypatch, no_project_settings):
    monkeypatch.setenv("OLMOCR_BASE_URL", "https://ocr.example.com/v1")
    monkeypatch.setenv("OLMOCR_API_KEY", "op-key")
    monkeypatch.setattr(olmocr, "check_base", lambda base: None)

    def fake_post(url, **kwargs):
        # A 200 whose answer was cut off by max_tokens: finish_reason "length".
        return _FakeResp(
            {"choices": [{"finish_reason": "length", "message": {"content": "half a pag"}}]}
        )

    monkeypatch.setattr(olmocr.outbound, "post", fake_post)

    with pytest.raises(olmocr.OlmOCRPageTruncated):
        olmocr.extract_page(b"\x89PNG fake-bytes", mime="image/png")
