"""Socket: where the key for the answers to workflow approvals comes from."""

from agentic_project_service.services.workflow_approval_store import signing_key


def test_the_file_is_read_and_a_key_from_the_environment_comes_first(monkeypatch, tmp_path):
    path = tmp_path / "key"
    path.write_text("from-the-file\n")
    monkeypatch.setenv("APPROVAL_SIGNING_KEY", "")
    monkeypatch.setenv("APPROVAL_SIGNING_KEY_FILE", str(path))
    assert signing_key() == "from-the-file"
    monkeypatch.setenv("APPROVAL_SIGNING_KEY", "from-env")
    assert signing_key() == "from-env"


def test_no_file_or_an_empty_one_is_no_key(monkeypatch, tmp_path):
    monkeypatch.delenv("APPROVAL_SIGNING_KEY", raising=False)
    monkeypatch.delenv("APPROVAL_SIGNING_KEY_FILE", raising=False)
    assert signing_key() is None
    monkeypatch.setenv("APPROVAL_SIGNING_KEY_FILE", str(tmp_path / "none"))
    assert signing_key() is None
    (tmp_path / "empty").write_text(" \n")
    monkeypatch.setenv("APPROVAL_SIGNING_KEY_FILE", str(tmp_path / "empty"))
    assert signing_key() is None
