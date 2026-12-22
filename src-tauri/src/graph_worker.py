"""One local Graphify scan. Usage: python -I -B graph_worker.py ROOT OUTPUT."""
from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import sys
import tempfile
from contextlib import redirect_stdout
from importlib.metadata import version
from pathlib import Path

# Never inherit the CLI's output location or optional external backends.
for key in list(os.environ):
    if key.startswith("GRAPHIFY_"):
        del os.environ[key]

from graphify import cache
from graphify.detect import _is_ignored, _is_sensitive, _parse_gitignore_line
from graphify.extract import _DISPATCH, extract
from graphify.manifest_ingest import is_package_manifest_path
from graphify.security import sanitize_label

VERSION = version("graphifyy")
FORMAT = 2
MAX_FILE = 768 * 1024
MAX_FILES = 4000
MAX_INPUT = 48 * 1024 * 1024
MAX_OUTPUT = 24 * 1024 * 1024
MAX_NODES, MAX_EDGES = 50_000, 100_000
MAX_ENTRIES = 100_000
SKIP_DIRS = set("""
    node_modules bower_components vendor generated gen __generated__ __pycache__
    out dist build target venv site-packages pods deriveddata bin obj coverage
    graphify-out releases third_party third-party secrets credentials
""".split())
# Fortran preprocessing can spawn an external compiler. Other excluded formats
# are data, binary assets or files that routinely carry unstructured values.
EXTENSIONS = set(_DISPATCH) - {
    ".json", ".tfvars", ".dmi", ".dmf", ".dmm", ".dme", ".dm",
    ".f", ".f90", ".f95", ".f03", ".f08",
}
CONFIG_FILES = {"package.json", "tsconfig.json", "jsconfig.json"}
OMIT_NAMES = re.compile(
    r"(?:^|[._-])(?:secrets?|credentials?|private[-_]?key|passwords?|"
    r"access[-_]?tokens?|api[-_]?keys?|service[-_]?account|id_rsa)(?:[._-]|$)"
    r"|\.(?:min|bundle|generated|gen|g|pb)\.[^.]+$",
    re.I,
)
# Defense in depth for accidentally committed material in otherwise normal files.
SENSITIVE = re.compile(
    rb"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|"
    rb"(?:api[_-]?key|password|private[_-]?key|client[_-]?secret|access[_-]?token)"
    rb"\"?\s*[:=]\s*['\"][^'\"\r\n]{6,}|"
    rb"\b(?:sk-[a-zA-Z0-9_-]{20,}|gh[pousr]_[a-zA-Z0-9]{24,}|AKIA[A-Z0-9]{16})",
    re.I,
)


def regular(path: Path, info: os.stat_result) -> bool:
    return (stat.S_ISREG(info.st_mode) and info.st_nlink == 1
            and not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            and path.resolve(strict=True) == path)


def checked_read(path: Path, limit: int) -> bytes:
    """Check the opened object before reading, even if a path changed during open."""
    info = path.lstat()
    if not regular(path, info) or info.st_size > limit:
        raise OSError("Unavailable file")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags | getattr(os, "O_BINARY", 0)), "rb") as stream:
        opened = os.fstat(stream.fileno())
        if not os.path.samestat(info, opened) or not regular(path, opened) or opened.st_size > limit:
            raise OSError("File changed")
        data = stream.read(limit + 1)
    after = path.lstat()
    if len(data) != opened.st_size or not os.path.samestat(opened, after) or not regular(path, after):
        raise OSError("File changed")
    return data


def ignore_patterns(folder: Path) -> list:
    patterns = []
    for name in (".gitignore", ".graphifyignore"):
        path = folder / name
        try:
            path.lstat()
        except FileNotFoundError:
            continue
        for raw in checked_read(path, 256 * 1024).decode("utf-8-sig").splitlines():
            if pattern := _parse_gitignore_line(raw):
                patterns.append((folder, pattern))
    return patterns


def allowed_source(path: Path) -> bool:
    name = path.name.lower()
    return ((path.suffix.lower() in EXTENSIONS or name in CONFIG_FILES or is_package_manifest_path(path))
            and not OMIT_NAMES.search(name) and not _is_sensitive(path))


def scan(root: Path):
    """Apply ignore rules before reading source, and prune excluded trees."""
    todo = [(root, [])]
    paths, match_cache = {}, {}
    fingerprint = hashlib.sha256(f"{VERSION}:{FORMAT}".encode())
    scanned = total = skipped = 0
    while todo:
        folder, inherited = todo.pop()
        try:
            patterns = inherited + ignore_patterns(folder)
            with os.scandir(folder) as listing:
                entries = []
                for entry in listing:
                    scanned += 1
                    if scanned > MAX_ENTRIES:
                        return paths, fingerprint.hexdigest(), skipped + 1
                    if not entry.name.startswith("."):
                        entries.append(entry)
        except (OSError, UnicodeError):
            # Never silently ignore unreadable exclusions.
            skipped += 1
            continue
        for entry in sorted(entries, key=lambda e: e.name):
            path = Path(entry.path)
            name = entry.name.lower()
            try:
                info = entry.stat(follow_symlinks=False)
                if (stat.S_ISLNK(info.st_mode)
                        or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                    continue
                if _is_ignored(path, root, patterns, _cache=match_cache):
                    continue
                if stat.S_ISDIR(info.st_mode):
                    if name not in SKIP_DIRS:
                        todo.append((path, patterns))
                    continue
                if not allowed_source(path) or not regular(path, info):
                    continue
                if len(paths) >= MAX_FILES or info.st_size > MAX_FILE or total + info.st_size > MAX_INPUT:
                    skipped += 1
                    continue
                relative = path.relative_to(root).as_posix().encode()
                if any(c < 32 for c in relative) or len(relative) > 1024:
                    skipped += 1
                    continue
                with path.open("rb") as source:
                    data = source.read(MAX_FILE + 1)
                if len(data) != info.st_size or b"\0" in data or SENSITIVE.search(data):
                    skipped += 1
                    continue
                digest = hashlib.sha256(data)
                fingerprint.update(relative + b"\0" + digest.digest())
                total += len(data)
                paths[path] = digest.hexdigest()
            except (OSError, UnicodeError):
                skipped += 1
    return paths, fingerprint.hexdigest(), skipped


def comparison_path(path):
    # Rust canonicalizes Windows directories to extended-length paths. Graphify
    # strips that prefix for cache reads. Compare both spellings identically
    # after resolving the actual path, without changing how files are opened.
    prefix = "\\\\?\\"
    if path.drive.startswith(prefix):
        tail = str(path)[len(prefix):]
        if tail[:4].upper() == "UNC\\":
            return type(path)("\\\\" + tail[4:])
        if tail[1:3] == ":\\":
            return type(path)(tail)
    return path


def restrict_extractor(paths, root, output):
    """Resolvers may follow imports and links. Only scanned files are readable."""
    runtime = tuple(comparison_path(Path(p).resolve()) for p in sys.path if p)
    output = comparison_path(output)
    sources = {comparison_path(p) for p in paths}
    folders = {comparison_path(root)}
    for path in sources:
        for directory in path.parents:
            if directory in folders:
                break
            folders.add(directory)

    def check(event, args):
        if event.startswith(("socket.", "subprocess.", "os.exec", "os.spawn", "os.posix_spawn", "os.system")):
            raise PermissionError("External actions disabled")
        if event not in ("open", "os.listdir", "os.scandir", "os.mkdir", "os.remove", "os.rename", "os.rmdir"):
            return
        for arg in args[:2 if event == "os.rename" else 1]:
            if isinstance(arg, int):
                continue
            path = comparison_path(Path(os.fsdecode(arg)).resolve())
            if path == output or output in path.parents:
                continue
            if event == "open":
                if args[2] & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC):
                    raise PermissionError("Read-only project")
                if path in sources:
                    continue
            elif event in ("os.listdir", "os.scandir"):
                if path in folders:
                    continue
            else:
                raise PermissionError("Read-only project")
            if not any(path.is_relative_to(base) for base in runtime):
                raise PermissionError("Outside indexed sources")

    sys.addaudithook(check)


def encoded(value) -> bytes:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode()


def atomic(path: Path, data: bytes):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        f.write(data)
    try:
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def project_graph(raw, paths, root, skipped):
    """Keep local symbols and their links, dropping code, metadata and stubs."""
    files = {path.relative_to(root).as_posix() for path in paths}
    nodes, edges, ids, links = [], [], set(), set()
    budget = MAX_OUTPUT - 1024
    for node in raw["nodes"]:
        source = node.get("source_file")
        label = sanitize_label(node.get("label"))
        key = node.get("id")
        if (source not in files or not label or not key or key in ids
                or node.get("file_type") == "rationale"):
            continue
        if len(key) > 512 or SENSITIVE.search(label.encode()):
            skipped += 1
            continue
        line_number = re.search(r"\d{1,9}", str(node.get("source_location", "")))
        line = max(1, int(line_number[0])) if line_number else 1
        item = {"id": key, "label": label, "file": source, "line": line,
                "source_file": source, "source_location": f"L{line}"}
        budget -= len(encoded(item)) + 1
        if len(nodes) >= MAX_NODES or budget < MAX_OUTPUT // 3:
            skipped += 1
            break
        nodes.append(item)
        ids.add(key)
    for edge in raw["edges"]:
        source, target = edge.get("source"), edge.get("target")
        relation = edge.get("relation") or "references"
        key = source, target, relation
        if source not in ids or target not in ids or key in links:
            continue
        item = {"source": source, "target": target, "relation": relation,
                "confidence": edge.get("confidence", "EXTRACTED")}
        budget -= len(encoded(item)) + 1
        if len(edges) >= MAX_EDGES or budget < 0:
            skipped += 1
            break
        links.add(key)
        edges.append(item)
    indexed = len({n["file"] for n in nodes})
    return {"version": VERSION, "files": indexed, "nodes": nodes, "edges": edges,
            "skipped": skipped + (len(paths) - indexed)}


def run(root, output):
    a, b = comparison_path(root), comparison_path(output)
    if not root.is_dir() or b.is_relative_to(a) or a.is_relative_to(b):
        raise ValueError("Provide separate project and cache directories")
    output.mkdir(parents=True, exist_ok=True)
    os.chdir(output)
    graph = output / "graph.json"
    manifest = output / "manifest.json"
    scanned, digest, skipped = scan(root)
    paths = list(scanned)
    hashes = {p.relative_to(root).as_posix(): h for p, h in scanned.items()}
    stamp = [digest, skipped]
    try:
        old = json.loads(manifest.read_bytes())
        if (old["stamp"] == stamp and old["hashes"] == hashes and graph.stat().st_size <= MAX_OUTPUT
                and old["checksum"] == hashlib.sha256(graph.read_bytes()).hexdigest()):
            return {"cached": True, "version": VERSION}
    except (OSError, KeyError, ValueError, TypeError):
        pass
    restrict_extractor(paths, root, output)
    # Graphify owns the per-file AST cache. A full input scan lets its resolvers
    # relink calls across files even when a target moved, disappeared or changed.
    (output / "graphify-out/cache/stat-index.json").unlink(missing_ok=True)
    with redirect_stdout(sys.stderr):
        raw = extract(paths, root=root, cache_root=output, parallel=False)
    keep = {cache.file_hash(p, root, cache_root=output) for p in paths}
    for entry in cache.cache_dir(output).glob("*.json"):
        if entry.stem not in keep:
            entry.unlink(missing_ok=True)
    result = project_graph(raw, paths, root, skipped)
    # Bind this graph to the per-file checksums without including source text
    # or thousands of file paths in every desktop graph lookup.
    result["source_hash"] = hashlib.sha256(encoded(hashes)).hexdigest()
    data = encoded(result)
    atomic(graph, data)
    atomic(manifest, encoded({"stamp": stamp, "checksum": hashlib.sha256(data).hexdigest(), "hashes": hashes}))
    return {"cached": False, "version": VERSION, "files": result["files"], "skipped": result["skipped"]}


# Previews disclose source text, so apply more conservative checks than those
# for extracting symbol names. Check before narrowing or truncating the lines.
PREVIEW_SECRET = re.compile(
    rb"(?:password|passwd|passphrase|api[_-]?key|secret|token|authorization|cookie)"
    rb"['\"]?\s*[:=]\s*['\"\x60][^'\"\x60\r\n]+|"
    rb"\b(?:bearer|basic)\s+[a-z0-9._+/=-]{6,}|"
    rb"\b(?:github_pat_|glpat-|xox[baprs]-|AIza|ASIA)[a-z0-9_.-]{8,}|"
    rb"\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+|"
    rb"\b[a-z][\w+.-]*://[^\s/@:]+:[^\s/@]+@",
    re.I,
)


def snippet(root: Path, output: Path, file: str, line: int, snapshot: str) -> dict:
    """Called only for an exact node match in the desktop's in-memory snapshot."""
    parts = file.split("/")
    if (line < 1 or len(file.encode()) > 1024 or any(ord(c) < 32 or c in "\\:" for c in file)
            or any(not p or p.startswith(".") or p.endswith((" ", ".")) for p in parts)
            or any(p.lower() in SKIP_DIRS for p in parts[:-1])):
        raise ValueError("Invalid source")
    hashes = json.loads(checked_read(output / "manifest.json", 12 * 1024 * 1024))["hashes"]
    if file not in hashes or hashlib.sha256(encoded(hashes)).hexdigest() != snapshot:
        return {"error": "stale"}

    path, patterns = root, []
    for part in parts:
        if not path.is_dir() or path.resolve(strict=True) != path:
            raise OSError("Unavailable folder")
        patterns.extend(ignore_patterns(path))
        path = path / part
        info = path.lstat()
        if (stat.S_ISLNK(info.st_mode)
                or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
                or _is_ignored(path, root, patterns)):
            raise OSError("Ignored path")
    if not allowed_source(path):
        raise OSError("Unsupported source")
    data = checked_read(path, MAX_FILE)
    if hashlib.sha256(data).hexdigest() != hashes[file]:
        return {"error": "stale"}
    if re.search(rb"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", data) or SENSITIVE.search(data) or PREVIEW_SECRET.search(data):
        raise ValueError("Unavailable source")
    lines = data.decode("utf-8-sig").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    if not lines[-1]:
        lines.pop()
    if line > len(lines):
        raise ValueError("Invalid location")
    start, end = max(1, line - 4), min(len(lines), line + 4)
    while start < end and sum(map(len, lines[start - 1:end])) + end - start > 800:
        if line - start > end - line:
            start += 1
        else:
            end -= 1
    text = "\n".join(lines[start - 1:end])
    return {"start": start, "end": end, "text": text if len(text) <= 800 else text[:799] + "…"}


if __name__ == "__main__":
    try:
        if len(sys.argv) == 7 and sys.argv[3] == "--snippet":
            root, output = map(Path, sys.argv[1:3])
            if root.is_symlink() or root.is_junction():
                raise OSError("Unavailable project")
            result = snippet(root.resolve(strict=True), output.resolve(strict=True),
                             sys.argv[4], int(sys.argv[5]), sys.argv[6])
            sys.stdout.buffer.write(encoded(result))
        else:
            print(json.dumps(run(*(Path(p).resolve() for p in sys.argv[1:]))))
    except Exception as exc:
        # Project paths, source text and raw parse errors must not reach the UI.
        print(json.dumps({"error": type(exc).__name__}))
        raise SystemExit(1)
