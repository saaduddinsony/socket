"""A download that Storage refuses for a moment is tried again."""

import io

import httpx
import pytest

from agentic_project_service.services import storage as module
from agentic_project_service.services.storage import StorageError, SupabaseStorage
from agentic_project_service.tasks import indexing

SOURCE = {"derivatives": {"page_text": [{"page": 1, "storage_path": "ai/1.txt"}]}}


@pytest.fixture
def storage(monkeypatch):
    """Answers with the given statuses, one after the other."""
    waits, calls = [], []

    def make(*statuses, headers=None):
        answers = iter(statuses)

        def handle(request):
            calls.append(request.url.path)
            status = next(answers)
            if status is None:
                raise httpx.ConnectError("refused", request=request)
            return httpx.Response(status, content=b"page one", headers=headers)

        client = httpx.Client(transport=httpx.MockTransport(handle))
        monkeypatch.setattr(module.httpx, "request", client.request)
        monkeypatch.setattr(module.httpx, "stream", client.stream)
        monkeypatch.setattr(module.time, "sleep", waits.append)
        found = SupabaseStorage(url="http://storage", service_key="k")
        found.waits, found.calls = waits, calls
        return found

    return make


@pytest.mark.parametrize("first", [429, 502, 503, 504, None])
def test_busy_then_fine(storage, first):
    found = storage(first, 200)
    assert found.download("ai", "1.txt") == b"page one"
    assert found.waits == [0.3]


def test_a_large_file_too(storage):
    found, file = storage(503, None, 200), io.BytesIO()
    assert found.download_to_file("ai/1.txt", file) == 8
    assert file.getvalue() == b"page one" and len(found.calls) == 3


def test_it_waits_as_long_as_asked_but_not_forever(storage):
    found = storage(429, 429, 200, headers={"Retry-After": "2"})
    found.download("ai", "1.txt")
    assert found.waits == [2.0, 2.0]
    found = storage(429, 200, headers={"Retry-After": "3600"})
    found.download("ai", "1.txt")
    assert found.waits[-1] == 3.0


@pytest.mark.parametrize("status", [400, 403, 404])
def test_a_real_no_is_not_asked_again(storage, status):
    found = storage(status)
    with pytest.raises(StorageError) as error:
        found.download("ai", "1.txt")
    assert len(found.calls) == 1 and not error.value.may_pass


def test_indexing_is_queued_again_instead_of_losing_the_pages(storage):
    with pytest.raises(StorageError):
        indexing.get_page_texts_from_derivative(SOURCE, storage=storage(503, 503, 503, 503))
    assert indexing.get_page_texts_from_derivative(SOURCE, storage=storage(404)) is None
