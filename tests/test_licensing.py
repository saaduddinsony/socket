"""Apache-2.0 for this repo; Studio NOTICE credits Supabase (spec §6.6)."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]   # repo root
STACK_LICENSE = ROOT / "LICENSE"
STUDIO_NOTICE = ROOT / "frontend/apps/studio/NOTICE"


def test_stack_license_is_apache():
    assert STACK_LICENSE.exists(), "LICENSE missing"
    assert "Apache License" in STACK_LICENSE.read_text()
    assert "Version 2.0" in STACK_LICENSE.read_text()


def test_studio_notice_credits_supabase():
    assert STUDIO_NOTICE.exists(), "studio NOTICE missing"
    body = STUDIO_NOTICE.read_text()
    assert "Supabase" in body
    assert "Apache License" in body or "Apache-2.0" in body


def test_root_notice_credits_both_projects():
    """Apache 2.0 section 4: a derivative work says where it comes from."""
    notice = ROOT / "NOTICE"
    assert notice.exists(), "NOTICE missing at the repository root"
    body = notice.read_text()
    for needed in ("Supabase, Inc.", "Powabase AI", "Apache License, Version 2.0", "not affiliated"):
        assert needed in body, f"NOTICE must keep: {needed}"


def test_readme_has_a_credits_section():
    body = (ROOT / "README.md").read_text()
    assert "## Credits" in body
    credits = body.split("## Credits", 1)[1].split("\n## ", 1)[0]
    assert "github.com/supabase/supabase" in credits
    assert "github.com/powabase-ai/powabase" in credits
    assert "(NOTICE)" in credits
