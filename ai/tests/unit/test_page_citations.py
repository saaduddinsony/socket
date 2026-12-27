"""Which page a citation points at (services/page_citations.py)."""

import uuid
from unittest.mock import MagicMock

import pytest

from agentic_project_service.services import page_citations as pages

SOURCE = str(uuid.uuid4())
P4 = "Refunds. A customer may return a product within 30 days of delivery."
P5 = "Shipping. Parcels leave the warehouse in Dhaka every morning at 9."
P6 = "Warranty. Every blender has a warranty of 24 months."


class _Storage:
    def __init__(self, texts):
        self.texts = texts
        self.asked = []

    def download_from_path(self, path):
        self.asked.append(path)
        return self.texts[path].encode()


def _session(texts, method="pdfplumber", source=SOURCE):
    session = MagicMock()
    records = [{"page": p, "storage_path": f"ai/{p}.txt"} for p in texts]
    session.execute.return_value.fetchall.return_value = [(source, records, method)]
    return session, _Storage({f"ai/{p}.txt": t for p, t in texts.items()})


def _cite(key="1", meta=None, **extra):
    return {"key": key, "source_id": SOURCE, "meta": meta or {"pages": [4, 5, 6]}, **extra}


def test_one_page_is_exact_without_reading_anything():
    session, storage = _session({4: P4})
    [c] = pages.add_pages(session, "Within 30 days [1].", [_cite(meta={"pages": [4]})], {}, storage)
    assert (c["page"], c["pages"], c["page_exact"], c["page_mentions"]) == (4, [4], True, [4])
    assert storage.asked == []


def test_each_mark_gets_the_page_of_its_own_sentence():
    session, storage = _session({4: P4, 5: P5, 6: P6})
    answer = "You can return it within 30 days of delivery [1]. The warranty is 24 months [1]."
    [c] = pages.add_pages(session, answer, [_cite()], {"1": f"{P4}\n\n{P5}\n\n{P6}"}, storage)
    assert c["page_mentions"] == [4, 6]
    assert (c["page"], c["pages"], c["page_exact"]) == (4, [4, 6], True)
    assert c["meta"][pages.META_KEY]["page"] == 4
    assert c["page_excerpts"] == {
        "4": "A customer may return a product within 30 days of delivery.",
        "6": "Every blender has a warranty of 24 months.",
    }


def test_a_mark_after_the_full_stop_belongs_to_the_sentence_before_it():
    session, storage = _session({4: P4, 5: P5, 6: P6})
    [c] = pages.add_pages(
        session, "Parcels leave Dhaka at 9 in the morning. [1]", [_cite()], {}, storage
    )
    assert c["page_mentions"] == [5]


def test_a_long_sentence_is_cut():
    assert len(pages._excerpt("warranty", "warranty " + "x" * 900)) <= pages.MAX_EXCERPT_CHARS


def test_an_unclear_statement_keeps_the_range():
    session, storage = _session({4: P4, 5: P5, 6: P6})
    [c] = pages.add_pages(session, "That is what the document says [1].", [_cite()], {}, storage)
    assert (c["page"], c["pages"], c["page_exact"]) == (None, [4, 5, 6], False)


def test_the_same_words_on_two_pages_are_not_guessed():
    session, storage = _session({4: P4, 5: P4 + " Again.", 6: P6})
    [c] = pages.add_pages(
        session, "Return a product within 30 days of delivery [1].", [_cite()], {}, storage
    )
    assert c["page"] is None and c["page_exact"] is False


def test_a_page_that_cannot_be_read_makes_the_answer_unclear():
    session, storage = _session({4: P4, 5: P5, 6: P6})
    del storage.texts["ai/5.txt"]
    [c] = pages.add_pages(
        session, "Return a product within 30 days of delivery [1].", [_cite()], {}, storage
    )
    assert (c["page"], c["pages"]) == (None, [4, 5, 6])


def test_only_the_part_inside_the_chunk_counts():
    # The chunk ends early on page 5, before the sentence that page 5 shares.
    five = "Shipping times and prices for all countries. " + P4
    segments = pages.split_chunk(
        P4 + "\n\nShipping times and prices for all countries.", {4: P4, 5: five}
    )
    assert "30" in segments[4] and "30" not in segments[5]


@pytest.mark.parametrize("method", ["txt-native", "markdown-native"])
def test_made_up_pages_of_text_files_are_not_reported(method):
    session, storage = _session({1: P4}, method=method)
    [c] = pages.add_pages(session, "30 days [1].", [_cite(meta={"pages": [1]})], {}, storage)
    assert "page" not in c


def test_tree_nodes_use_their_page_range():
    assert pages.chunk_pages({"start_page": 3, "end_page": 5}) == [3, 4, 5]
    assert pages.chunk_pages({"start_page": 3}) == [3]
    assert pages.chunk_pages({"start_page": 1, "end_page": 10**9}) == [1]
    assert pages.chunk_pages({"pages": ["2", None, 0, 2]}) == [2]
    assert pages.chunk_pages(None) == []


def test_tool_results_and_chunks_without_pages_stay_as_they_are():
    session, storage = _session({})
    given = [
        {"key": "1", "kind": "tool_call", "source_id": None, "meta": {}},
        {"key": "2", "source_id": SOURCE, "meta": {"title": "x"}},
    ]
    assert pages.add_pages(session, "a [1] b [2]", given, {}, storage) == given
    session.execute.assert_not_called()


def test_a_failure_leaves_the_citations_alone():
    session = MagicMock()
    session.execute.side_effect = RuntimeError("down")
    given = [_cite()]
    assert pages.add_pages(session, "x [1]", given) is given
    session.rollback.assert_called_once()


def test_bangla_words_keep_their_vowel_signs():
    assert pages.words("মুরগির খাবার, ডিম।") == {"মুরগির", "খাবার", "ডিম"}
    four, five = "মুরগির খাবার দিনে দুইবার দিতে হবে।", "ডিম সকালে সংগ্রহ করুন।"
    segments = {4: pages.words(four), 5: pages.words(five)}
    assert pages.best_page("সকালে ডিম সংগ্রহ করতে হয়", segments) == 5


def test_text_without_spaces_is_compared_by_pairs():
    segments = {1: pages.words("退货期限为三十天"), 2: pages.words("保修期为二十四个月")}
    assert pages.best_page("可以在三十天内退货", segments) == 1


def test_stored_details_come_back_to_the_top():
    details = {"page": 4, "pages": [4], "page_exact": True, "page_mentions": [4]}
    assert pages.lift_pages({"key": "1", "meta": {pages.META_KEY: details}})["page"] == 4
    assert "page" not in pages.lift_pages({"key": "1", "meta": {}})
