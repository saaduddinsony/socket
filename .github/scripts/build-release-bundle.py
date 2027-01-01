#!/usr/bin/env python3
"""Builds what a running Socket downloads to update itself.

    build-release-bundle.py <version> <output dir> [--notes FILE] [--url URL] [--moved SERVICE:PATH ...]

Writes socket-stack-<version>.tar.gz, with the files of the install folder that a release
replaces, and socket-release.json, which describes the release and carries the checksum
of that archive. Both are attached to the GitHub release.

The updater (frontend/apps/studio/provisioner/update.mjs) refuses an archive that holds
anything else, so the list below and isBundlePath() there must stay the same.
"""
import argparse
import datetime
import gzip
import hashlib
import io
import json
import pathlib
import re
import tarfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
VERSION = re.compile(r"^\d+\.\d+\.\d+$")


OPERATOR_SCRIPTS = [
    "restore-backup.sh",
    "repair-storage-files.sh",
    "reset-dashboard-login.sh",
    "list-open-to-api.sh",
]


def bundle_files(root=ROOT):
    files = ["docker-compose.yml", "volumes/api/kong.yml", ".env.example"]
    # Scripts an operator runs by hand on the server. Never smoke-test.sh: it wipes volumes.
    files += [name for name in OPERATOR_SCRIPTS if (root / name).is_file()]
    files += sorted(f"volumes/db/{path.name}" for path in (root / "volumes/db").glob("*.sql"))
    return files


def build(version, out_dir, notes="", url=None, requires=None, moved_mounts=None, root=ROOT):
    root = pathlib.Path(root)
    if not VERSION.match(version):
        raise SystemExit(f"'{version}' is not a version like 1.2.3")
    out_dir = pathlib.Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    raw = io.BytesIO()
    # The same bytes for the same files, so a checksum can be compared between builds
    with gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as zipped:
        with tarfile.open(fileobj=zipped, mode="w") as archive:
            for name in bundle_files(root):
                data = (root / name).read_bytes()
                info = tarfile.TarInfo(name)
                info.size = len(data)
                info.mode = 0o755 if name.endswith(".sh") else 0o644
                archive.addfile(info, io.BytesIO(data))

    bundle_name = f"socket-stack-{version}.tar.gz"
    (out_dir / bundle_name).write_bytes(raw.getvalue())

    manifest = {
        "version": version,
        "published_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "notes": notes,
        "url": url,
        "bundle": {"name": bundle_name, "sha256": hashlib.sha256(raw.getvalue()).hexdigest()},
        # 2: an updater that also puts the AI service's tables back when an update fails, which
        # every version since 0.9.2 has. The AI service changes them from 0.16.0 on. Raise it,
        # or set "manual": true, for a release that needs steps the updater does not know.
        "requires": requires or {"updater": 2},
        # "service:/path/in/container" for every data mount this release moves on purpose.
        # The updater stops on any other mount that would change.
        "moved_mounts": moved_mounts or [],
    }
    (out_dir / "socket-release.json").write_text(json.dumps(manifest, indent=2) + "\n")
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("version")
    parser.add_argument("out_dir")
    parser.add_argument("--notes", help="file with the release notes (Markdown)")
    parser.add_argument("--url", help="address of the release page")
    parser.add_argument(
        "--moved",
        action="append",
        default=[],
        metavar="SERVICE:PATH",
        help="a mount this release moves on purpose, and carries the data over itself",
    )
    args = parser.parse_args()
    text = pathlib.Path(args.notes).read_text() if args.notes else ""
    print(json.dumps(build(args.version, args.out_dir, notes=text, url=args.url, moved_mounts=args.moved), indent=2))
