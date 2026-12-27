"""The Claude plugin in claude-plugin/ keeps to what Anthropic's plugin directory checks.

These are the checks of the directory's pre-submission list that can be made without
the directory itself. `claude plugin validate ./claude-plugin --profile directory`
covers the manifest's schema.
"""
import json
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "claude-plugin"
MANIFEST = PLUGIN / ".claude-plugin" / "plugin.json"

IMAGES = {".png", ".jpg", ".jpeg", ".gif", ".webp"}
TEXT = {".md", ".json", ".svg", ""}  # "" is LICENSE


def manifest():
    return json.loads(MANIFEST.read_text())


def plugin_files():
    return [p for p in PLUGIN.rglob("*") if p.is_file()]


def front_matter(path: Path) -> dict:
    match = re.match(r"---\n(.*?)\n---\n", path.read_text(), re.S)
    assert match, f"{path} has no front matter"
    fields = {}
    for line in match.group(1).splitlines():
        key, _, value = line.partition(":")
        fields[key.strip()] = value.strip()
    return fields


def test_manifest_has_what_the_directory_reads():
    data = manifest()
    assert re.fullmatch(r"[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?", data["name"])
    # Whole names the directory reserves, and a bare "socket", which other publishers use
    assert data["name"] not in {"claude", "anthropic", "official", "plugin", "mcp", "test", "socket"}
    for field in ("displayName", "version", "description", "license"):
        assert data.get(field), f"plugin.json has no {field}"
    assert data["author"]["name"]
    for field in ("supportUrl", "privacyPolicyUrl", "documentationUrl", "homepage"):
        assert data[field].startswith("https://"), field
    icon = PLUGIN / data["icon"]
    assert icon.is_file() and icon.suffix in IMAGES


def test_marketplace_entry_points_at_the_plugin():
    market = json.loads((ROOT / ".claude-plugin" / "marketplace.json").read_text())
    entry = next(p for p in market["plugins"] if p["name"] == manifest()["name"])
    assert (ROOT / entry["source"]).resolve() == PLUGIN


def test_readme_and_license():
    readme = (PLUGIN / "README.md").read_text()
    outside_code = re.sub(r"```.*?```", "", readme, flags=re.S)
    assert len(outside_code.split()) >= 40
    # The directory wants the README to say what the plugin sends and where
    assert "## What this plugin sends, and where" in readme
    assert "Apache License" in (PLUGIN / "LICENSE").read_text()
    assert manifest()["license"] == "Apache-2.0"
    assert (PLUGIN / "PRIVACY.md").is_file()


def test_only_files_the_directory_accepts():
    files = plugin_files()
    assert len(files) <= 512
    for path in files:
        assert not path.is_symlink(), f"{path} is a symbolic link"
        assert path.name not in {".DS_Store", "Thumbs.db", "desktop.ini"}
        assert path.suffix in IMAGES | TEXT, f"{path} is a kind of file the directory holds back"
        if path.suffix not in IMAGES:
            assert path.stat().st_size < 256 * 1024, f"{path} is too large"
    # A top-level bin/ stops the Claude apps from installing the plugin at all
    assert not (PLUGIN / "bin").exists()
    # Nothing runs on the user's computer: no hooks, scripts or package installs
    for name in ("hooks", "scripts", "package.json", "node_modules", ".npmrc"):
        assert not (PLUGIN / name).exists(), f"{name} would be held for a reviewer"


def test_connector_asks_the_user_for_address_and_token():
    servers = json.loads((PLUGIN / ".mcp.json").read_text())["mcpServers"]
    options = manifest()["userConfig"]
    for name, server in servers.items():
        assert server["type"] == "http"
        assert set(server) <= {"type", "url", "headers"}, f"{name} runs something"
        # A Socket server has a different address for every user
        assert re.fullmatch(r"\$\{user_config\.[a-z_]+\}", server["url"])
        for value in server.get("headers", {}).values():
            for key in re.findall(r"\$\{user_config\.([a-z_]+)\}", value):
                assert options[key].get("sensitive") is True, f"{key} must be masked"
    referenced = set(re.findall(r"\$\{user_config\.([a-z_]+)\}", (PLUGIN / ".mcp.json").read_text()))
    assert referenced == set(options), "every option is used, and every reference is declared"
    for option in options.values():
        assert option["type"] and option["title"] and option["description"]


def test_no_secret_or_private_detail_in_any_file():
    secret = re.compile(r"eyJ[A-Za-z0-9_-]{10,}|sbp_[a-f0-9]{40}|sk-[A-Za-z0-9]{10,}|ghp_|BEGIN [A-Z ]*PRIVATE KEY")
    for path in plugin_files():
        if path.suffix in IMAGES:
            continue
        assert not secret.search(path.read_text()), f"{path} holds something that looks like a secret"


def test_every_skill_can_be_loaded():
    skills = sorted(p for p in (PLUGIN / "skills").iterdir() if p.is_dir())
    assert skills, "the plugin has no skills"
    names = set()
    for folder in skills:
        fields = front_matter(folder / "SKILL.md")
        assert fields["name"] == folder.name
        assert len(fields["description"]) > 40
        names.add(fields["name"])
    # A skill may point at another one only if it ships with the plugin
    for folder in skills:
        body = (folder / "SKILL.md").read_text()
        for mentioned in re.findall(r"`([a-z-]+)` skill", body):
            assert mentioned in names, f"{folder.name} points at a skill named {mentioned}"


def test_the_agent_skill_has_one_home():
    """The skill for coding tools lives in the plugin; a second copy would drift."""
    assert not (ROOT / "skills" / "socket" / "SKILL.md").exists()


def test_repository_stays_within_what_the_directory_can_read():
    """The directory refuses to validate a repository with 10,000 files and folders or more."""
    tracked = subprocess.run(
        ["git", "ls-files"], cwd=ROOT, capture_output=True, text=True, check=True
    ).stdout.splitlines()
    folders = {str(parent) for name in tracked for parent in Path(name).parents}
    assert len(tracked) + len(folders) < 9500
