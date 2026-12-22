#!/usr/bin/env python3
"""Build a relocatable CPython + Graphify runtime with offline semantic search.

Requires Python >=3.10 and curl on the build host. From the project root:
  python3 scripts/graph-runtime.py               # both platforms
  python3 scripts/graph-runtime.py mac --offline # reuse verified downloads

graph-runtime.lock.json pins Astral python-build-standalone install_only_stripped
(release and checksums from uv 0.12.13 crates/uv-python/download-metadata.json),
its upstream license files, PyPI wheels (release JSON digests), and the upstream
Sentence Transformers multilingual MiniLM ONNX model (HF revision + LFS digests).
The CPU runtime needs macOS 14+ or Windows x64 with Visual C++ v14 runtime.
No package build scripts, pip or global installation run on user machines.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from pathlib import Path, PurePosixPath
import platform
import shutil
import stat
import subprocess
import tarfile
import tempfile
from urllib.parse import urlparse
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

LOCK = Path(__file__).with_suffix(".lock.json")
OUT = LOCK.resolve().parents[1] / ".tools" / "graph-bundles"
CACHE = OUT / "downloads"
PYTHON = {"mac": "bin/python3.13", "win": "python.exe"}
STDLIB = {"mac": "lib/python3.13", "win": "Lib"}


def fetch(spec, offline, *, asset=False):
    url, digest = spec
    uri = urlparse(url)
    if uri.scheme != "https" or uri.hostname not in {
        "files.pythonhosted.org", "releases.astral.sh", "raw.githubusercontent.com",
        "huggingface.co",
    }:
        raise ValueError(f"Unknown upstream {url}")
    dest = CACHE / (digest if asset else PurePosixPath(uri.path).name)
    if not dest.is_file():
        if offline:
            raise FileNotFoundError(f"Download missing: {dest}")
        with tempfile.TemporaryDirectory(dir=CACHE) as td:
            download = Path(td) / "data"
            subprocess.run(
                ["curl", "-fsSL", "--proto", "=https", "--retry", "3",
                 "--max-time", "600", "--output", str(download), url], check=True
            )
            if sha256(download.read_bytes()).hexdigest() != digest:
                raise ValueError(f"Checksum mismatch: {url}")
            download.replace(dest)
    elif sha256(dest.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Checksum mismatch, remove cached file: {dest}")
    return dest


def write(root, name, data):
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts or ":" in name or "\\" in name:
        raise ValueError(f"Invalid archive member: {name}")
    dest = root.joinpath(*path.parts)
    dest.parent.mkdir(parents=True, exist_ok=True)
    with dest.open("xb") as f:
        f.write(data)


def runtime_member(target, name):
    if name in {PYTHON[target], "BUILD", "LICENSE.txt"}:
        return True
    if target == "win":
        if name.startswith("DLLs/"):
            return not name.startswith(("DLLs/_test", "DLLs/_ctypes_test", "DLLs/_tkinter",
                                        "DLLs/tcl", "DLLs/tk8"))
        if "/" not in name and name.endswith(".dll"):
            return True
    # The arm64 standalone interpreter is statically linked. It does not need
    # the separate embeddable libpython dylib or GUI, dev and installer files.
    if not name.startswith(STDLIB[target] + "/"):
        return False
    return not (
        set(PurePosixPath(name).parts) &
        {"__pycache__", "ensurepip", "idlelib", "tkinter", "site-packages", "venv"}
        or "_tkinter." in name or name.endswith((".pyc", ".pyo", ".exe"))
    )


def unpack_interpreter(folder, target, archive):
    with tarfile.open(archive, "r:gz") as src:
        for member in src:
            if member.isfile() and member.name.startswith("python/"):
                name = member.name.removeprefix("python/")
                if runtime_member(target, name):
                    write(folder, name, src.extractfile(member).read())
    (folder / PYTHON[target]).chmod(0o755)
    if not (folder / STDLIB[target] / "os.py").is_file():
        raise ValueError("Unexpected interpreter archive layout")


def unpack_wheel(site, path):
    with ZipFile(path) as src:
        for item in src.infolist():
            name = item.filename
            if item.is_dir() or "tests" in PurePosixPath(name).parts:
                continue
            # The Python CPU binding is self-contained. Skip the duplicate C API
            # binary and training, model conversion and quantization utilities.
            if name.startswith(("onnxruntime/transformers/", "onnxruntime/tools/",
                                "onnxruntime/quantization/", "onnxruntime/datasets/",
                                "onnxruntime/capi/libonnxruntime.")) or name == "onnxruntime/capi/onnxruntime.dll":
                continue
            if ".data/" in name or name.endswith(".pth") or stat.S_ISLNK(item.external_attr >> 16):
                raise ValueError(f"Unexpected wheel install hook or layout in {path}: {name}")
            write(site, name, src.read(item))


def notices(folder, site, upstream, packages):
    for notice in upstream:
        write(folder, "licenses/python-build-standalone/" + notice.name, notice.read_bytes())
    # The upstream Groovy 0.1.2 wheel declares MIT and the author's name in
    # METADATA but lacks a license file. Include the same standard MIT grant
    # as tree-sitter-c, with Groovy's own attribution.
    grant = next(site.glob("tree_sitter_c-*.dist-info/licenses/LICENSE")).read_text()
    grant = grant[grant.index("Permission is hereby granted"):]
    groovy = "tree-sitter-groovy 0.1.2\nAmaan Qureshi and contributors\nMIT License\n\n"
    write(folder, "licenses/tree-sitter-groovy.txt", (groovy + grant).encode())
    lines = [
        "Herness local AST and semantic search runtime",
        "CPython 3.13.15 and python-build-standalone 20260901",
        "See LICENSE.txt in the root or lib/python3.13, and licenses/python-build-standalone.",
        "Wheel licenses and notices are under site-packages/*.dist-info.",
        "Additional tree-sitter-groovy attribution is under licenses/.",
        "ONNX Runtime license and third-party notices are under site-packages/onnxruntime.",
        "Hugging Face tokenizers license is under licenses/tokenizers.",
        "Sentence Transformers paraphrase-multilingual-MiniLM-L12-v2 (Apache-2.0).",
        "See models/semantic/README.md and LICENSE. The official int8 ONNX weights",
        "and tokenizer are used unchanged for CPU inference with mean pooling.",
        "Sources and SHA-256 digests", ""
    ]
    lines.extend(f"{digest}  {url}" for url, digest in packages)
    for dist in site.glob("*.dist-info"):
        if dist.name.startswith("onnxruntime-") and all(
            (site / "onnxruntime" / name).is_file() for name in ("LICENSE", "ThirdPartyNotices.txt")
        ):
            continue
        if dist.name.startswith("tokenizers-") and (folder / "licenses/tokenizers/LICENSE").is_file():
            continue
        if not dist.name.startswith("tree_sitter_groovy-") and not any(
                p.is_file() and p.name.lower().startswith(("license", "licence", "copying"))
                for p in dist.rglob("*")):
            raise ValueError(f"Missing wheel license: {dist.name}")
    write(folder, "ThirdPartyNotices.txt", ("\n".join(lines)+"\n").encode())


# The native smoke test uses only temporary synthetic inputs. No repo is read.
SMOKE = """
from importlib import import_module, metadata
from pathlib import Path
import sys
import networkx, numpy, rapidfuzz
from graphify.extract import extract
assert metadata.version("graphifyy") == "0.9.61"
assert sys.flags.isolated and sys.flags.dont_write_bytecode
assert all(Path(p).is_relative_to(Path(sys.prefix)) for p in sys.path)
languages = [d.name for d in metadata.distributions() if d.name.startswith('tree-sitter-')]
assert len(languages) >= 25
for name in languages:
    import_module(name.replace('-', '_'))
root = Path.cwd()
p = root / 'source.py'
p.write_text('def quantity(): return 42\\ndef total(): return quantity()\\n')
tree = extract([p], cache_root=root)
assert any(e['relation']=='calls' for e in tree['edges'])
print('Verified Graphify 0.9.61,', len(languages), 'parsers and a real call edge')

import onnxruntime as ort
from tokenizers import Tokenizer
ort.disable_telemetry_events()
models = Path(sys.prefix) / 'models/semantic'
tok = Tokenizer.from_file(str(models / 'tokenizer.json'))
tok.enable_truncation(max_length=128)
tok.enable_padding(pad_id=1, pad_token='<pad>')
enc = tok.encode_batch(['не удаётся оплатить заказ', 'checkout payment failed',
                        'обновили цвет иконки профиля'])
options = ort.SessionOptions()
options.intra_op_num_threads = 2
options.inter_op_num_threads = 1
session = ort.InferenceSession(str(models / 'model.onnx'), sess_options=options,
                               providers=['CPUExecutionProvider'])
inputs = {name: numpy.array([getattr(e, prop) for e in enc], dtype=numpy.int64)
          for name, prop in [('input_ids', 'ids'), ('attention_mask', 'attention_mask'),
                             ('token_type_ids', 'type_ids')]}
states = session.run(None, inputs)[0]
vectors = (states * inputs['attention_mask'][:, :, None]).sum(1)
vectors /= numpy.linalg.norm(vectors, axis=1, keepdims=True)
assert vectors.shape == (3, 384) and numpy.isfinite(vectors).all()
assert vectors[0] @ vectors[1] > vectors[0] @ vectors[2] + 0.15
print('Verified offline multilingual MiniLM CPU search, RU to EN')
"""


def package(target, lock, offline):
    with ThreadPoolExecutor(max_workers=6) as pool:
        files = list(pool.map(lambda spec: fetch(spec, offline), lock[target]))
        licenses = list(pool.map(lambda spec: fetch(spec, offline), lock["notices"]))
        semantic = list(pool.map(lambda spec: fetch(spec, offline, asset=True),
                                 lock["semantic"].values()))
    with tempfile.TemporaryDirectory(dir=OUT) as td:
        tmp = Path(td)
        folder = tmp / target
        unpack_interpreter(folder, target, files[0])
        site = folder / STDLIB[target] / "site-packages"
        for wheel in files[1:]:
            unpack_wheel(site, wheel)
        for name, asset in zip(lock["semantic"], semantic, strict=True):
            write(folder, name, asset.read_bytes())
        notices(folder, site, licenses, [*lock[target], *lock["semantic"].values()])
        native = (platform.system(), platform.machine().lower())
        if native == {"mac": ("Darwin", "arm64"), "win": ("Windows", "amd64")}[target]:
            subprocess.run([str(folder / PYTHON[target]), "-I", "-B", "-X", "utf8", "-c", SMOKE],
                           check=True, cwd=tmp, timeout=90)
        archive = tmp / (target + ".zip")
        with ZipFile(archive, "w") as z:
            for file in sorted(folder.rglob("*")):
                if not file.is_file():
                    continue
                name = file.relative_to(folder).as_posix()
                info = ZipInfo(name, date_time=(2026, 9, 1, 0, 0, 0))
                info.create_system = 3
                info.external_attr = (0o100755 if name == PYTHON[target] else 0o100644) << 16
                z.writestr(info, file.read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=6)
        with ZipFile(archive) as z:
            if z.testzip() is not None:
                raise ValueError(f"Bad archive: {archive}")
            size = sum(f.file_size for f in z.infolist())
        # Replace only the private staging tree created by this build tool.
        if (OUT / target).exists():
            shutil.rmtree(OUT / target)
        folder.replace(OUT / target)
        archive = archive.replace(OUT / archive.name)
        print(f"{archive.name}: {archive.stat().st_size:,} bytes ({size:,} unpacked)",
              sha256(archive.read_bytes()).hexdigest(), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", choices=("mac", "win", "both"), nargs="?", default="both")
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()
    CACHE.mkdir(parents=True, exist_ok=True)
    lock = json.loads(LOCK.read_text(encoding="utf-8"))
    for name in PYTHON if args.target == "both" else (args.target,):
        package(name, lock, args.offline)
