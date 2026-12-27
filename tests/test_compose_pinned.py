"""The OSS compose must reference only pinned, published images — no :latest,
no build: contexts (spec criterion 2). Pins the exact ghcr namespace."""
from pathlib import Path

import yaml

COMPOSE = Path(__file__).resolve().parent.parent / "docker-compose.yml"
NS = "ghcr.io/saaduddinsony"


def _services():
    return yaml.safe_load(COMPOSE.read_text())["services"]


def test_no_build_contexts():
    offenders = [n for n, s in _services().items() if "build" in s]
    assert not offenders, f"services still build from source: {offenders}"


def test_no_latest_and_no_unpinned():
    for name, svc in _services().items():
        image = svc.get("image", "")
        assert image, f"service {name} has no image"
        if name in ("studio", "provisioner", "storage-catalog"):
            # Released from this repository under the number in version.txt, so the compose
            # file and the image always match. A server that already holds an older image
            # under `latest` would keep it.
            version = (COMPOSE.parent / "version.txt").read_text().strip()
            assert image.endswith(":${SOCKET_STUDIO_VERSION:-%s}" % version), image
            assert svc.get("pull_policy") == "${SOCKET_STUDIO_PULL:-always}", name
            continue
        assert not image.endswith(":latest"), f"{name} pins :latest"
        assert ":" in image.rsplit("/", 1)[-1], f"{name} has no tag: {image}"


def test_socket_images_are_pinned_ghcr():
    svcs = _services()
    ai = svcs["project-api"]["image"]
    studio = svcs["studio"]["image"]
    # Built from ai/ and published by release.yml under the tag in ai/VERSION
    assert ai == f"{NS}/socket-ai:{(COMPOSE.parent / 'ai/VERSION').read_text().strip()}"
    assert studio.startswith(f"{NS}/powabase-studio:"), studio
    # project-worker shares the image
    assert svcs["project-worker"]["image"] == ai


def test_studio_image_is_published_for_x86_and_arm():
    """Clients run Socket on ARM servers too. An image with one architecture breaks their pull."""
    workflow = (COMPOSE.parent / ".github/workflows/build-studio.yml").read_text()
    assert "platform: linux/amd64" in workflow and "platform: linux/arm64" in workflow
    # Built on a runner of the same kind: a Node build under QEMU crashes
    assert "runner: ubuntu-24.04-arm" in workflow and "setup-qemu-action" not in workflow
    # One tag for both, and the publish fails if either is missing
    assert "imagetools create" in workflow
    assert "has no $platform image" in workflow


def test_whole_stack_is_tried_on_x86_and_arm():
    workflow = (COMPOSE.parent / ".github/workflows/stack-test.yml").read_text()
    assert "arch: [amd64, arm64]" in workflow
    assert "'ubuntu-24.04-arm' || 'ubuntu-latest'" in workflow
    assert "tests/stack/check.sh" in workflow
    # A server set up today, and one from before Postgres 17 that moves its data
    # Only the short run, which has to be asked for, leaves the second one out
    assert """inputs.short && '["new"]' || '["new", "moved"]'""" in workflow
    short = yaml.safe_load(workflow)[True]["workflow_dispatch"]["inputs"]["short"]
    assert short["default"] is False
    assert "tests/stack/postgres-17.sh" in workflow
    check = (COMPOSE.parent / "tests/stack/check.sh").read_text()
    # It creates and restores a project, so it must refuse to run unless told the install is a throwaway
    assert check.index("SOCKET_STACK_CHECK") < check.index("docker compose")
    assert "tests/stack/ai.sh" in workflow
    ai = (COMPOSE.parent / "tests/stack/ai.sh").read_text()
    assert ai.index("SOCKET_STACK_CHECK") < ai.index("docker run")


def test_the_ai_image_is_published_for_x86_and_arm_before_the_release():
    workflow = yaml.safe_load((COMPOSE.parent / ".github/workflows/release.yml").read_text())
    jobs = workflow["jobs"]
    build = jobs["build-ai"]
    machines = {entry["platform"]: entry["runner"] for entry in build["strategy"]["matrix"]["include"]}
    assert machines == {"linux/amd64": "ubuntu-latest", "linux/arm64": "ubuntu-24.04-arm"}
    # A server must never be offered a release whose AI image it cannot pull
    assert "publish-ai" in jobs["release"]["needs"]
    checks = " ".join(step.get("run", "") for step in jobs["publish-ai"]["steps"])
    assert "without a login" in checks and "has no $platform image" in checks


def test_the_ai_tag_and_its_notes_belong_together():
    version = (COMPOSE.parent / "ai/VERSION").read_text().strip()
    assert f"## {version}\n" in (COMPOSE.parent / "ai/CHANGES.md").read_text()
