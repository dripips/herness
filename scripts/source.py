#!/usr/bin/env python3
"""Package only Herness sources, or print the release version used by all packagers."""
import argparse
import hashlib
import json
import re
import tempfile
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
FILES = (
    "LICENSE", "NOTICE", ".gitignore", "Herness.html", "Herness-phone.html", "package.json", "package-lock.json",
    "src-tauri/Cargo.toml", "src-tauri/Cargo.lock", "src-tauri/tauri.conf.json",
    "src-tauri/build.rs", "src-tauri/Info.plist",
)
RELAY = ("relay/auth.mjs", "relay/auth.test.mjs", "relay/events.mjs", "relay/events.test.mjs",
         "relay/package.json", "relay/package-lock.json", "relay/fail2ban-filter.conf", "relay/fail2ban-jail.local",
         "relay/ACCOUNT.md", "relay/README.md", "relay/server.mjs", "relay/server.test.mjs", "relay/bench.mjs",
         "relay/install/check.sh", "relay/install/install.sh",
         "relay/herness-relay.service", "relay/Caddyfile.example", "relay/nginx-ip.conf.example")
TREES = (".github", "ui", "tests", "scripts", "src-tauri/icons", "src-tauri/src")


def version():
    value = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.+-]+)?", value):
        raise SystemExit("Invalid package.json version")
    return value


def sources(relay):
    selected = ("LICENSE", "NOTICE", "SERVER.md", "DEVICES.md", "scripts/relay-account.command") if relay else FILES
    for name in selected + RELAY:
        path = ROOT / name
        if not path.is_file() or path.resolve() != path:
            raise SystemExit(f"Missing source or unexpected symlink: {name}")
        yield path
    if relay:
        return
    for path in sorted(ROOT.glob("*.md")):
        if path.is_file() and not path.is_symlink():
            yield path
    for name in TREES:
        directory = ROOT / name
        if not directory.is_dir() or directory.resolve() != directory:
            raise SystemExit(f"Missing directory or unexpected symlink: {name}")
        for path in sorted(directory.rglob("*")):
            parts = path.relative_to(directory).parts
            if any(p.startswith(".") or p in {"__pycache__", "node_modules"} for p in parts):
                continue
            if path.is_file() and not path.is_symlink() and path.suffix not in {".pyc", ".pyo"}:
                yield path


def package(relay=False):
    output = ROOT / "releases" / version() / ("Herness-relay.zip" if relay else "Herness-source.zip")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as stage:
        archive = Path(stage) / output.name
        with ZipFile(archive, "w", compression=ZIP_DEFLATED) as z:
            for path in sources(relay):
                z.write(path, "herness/" + path.relative_to(ROOT).as_posix())
        with ZipFile(archive) as z:
            if z.testzip() is not None:
                raise SystemExit("Source ZIP failed integrity verification")
        archive.replace(output)
    print(hashlib.sha256(output.read_bytes()).hexdigest(), output.relative_to(ROOT))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", action="version", version=version())
    parser.add_argument("--relay", action="store_true", help="Package only the self-hosted relay and its documentation")
    package(parser.parse_args().relay)
