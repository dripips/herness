#!/usr/bin/env bash
# Build the Windows x64 portable version from an already prepared desktop UI.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
release="$root/releases/$(python3 scripts/source.py --version)"
target=x86_64-pc-windows-gnullvm
export CARGO_HOME="$root/.tools/cargo" RUSTUP_HOME="$root/.tools/rustup"
export TMPDIR="$root/.tools/windows-tmp" CARGO_TARGET_DIR="$root/src-tauri/target"
export LLVM_HOME="$root/.tools/llvm" PATH="$root/.tools/llvm/bin:$CARGO_HOME/bin:$PATH"
mkdir -p "$TMPDIR"
export CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_LINKER=x86_64-w64-mingw32-clang
export CC_x86_64_pc_windows_gnullvm=x86_64-w64-mingw32-clang AR_x86_64_pc_windows_gnullvm=llvm-ar
export HOST_CC=/usr/bin/clang HOST_CXX=/usr/bin/clang++ HOST_AR=/usr/bin/ar
test -x "$LLVM_HOME/bin/x86_64-w64-mingw32-clang" || { echo "Missing .tools/llvm, see WINDOWS.md" >&2; exit 1; }
test -x "$CARGO_HOME/bin/cargo" || { echo "Missing local cargo, see WINDOWS.md" >&2; exit 1; }
case "${1:-}" in
  --build-only) ;;
  '') grep -q '<script' dist/index.html || { echo "Run npm run build first" >&2; exit 1; } ;;
  *) echo "Usage: $0 [--build-only]" >&2; exit 2 ;;
esac
cargo build --manifest-path src-tauri/Cargo.toml --release --locked --target "$target" --features tauri/custom-protocol
bin="$CARGO_TARGET_DIR/$target/release"
file "$bin/herness.exe"
if [[ ${1:-} == --build-only ]]; then exit 0; fi
for asset in app.js app.css index.html; do
  grep -Fq "dist/$asset" "$bin/herness.d" || { echo "Missing embedded $asset" >&2; exit 1; }
done

# The matching notices aren't included in the webview2-com-sys crate.
# Fetch data only if missing. Never execute downloaded files.
fetch() {
  local name=$1 hash=$2 url=$3
  if [[ ! -s "$TMPDIR/$name" ]]; then
    curl -fsSL --proto '=https' --retry 2 --max-time 60 "$url" -o "$TMPDIR/$name"
  fi
  printf '%s  %s\n' "$hash" "$TMPDIR/$name" | shasum -a 256 -c -
}
fetch webview2.nupkg 56c9f26bdd07916a2d1949fb58a5c7e434dfa1173577dca879206050c4e718db \
  https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.3800.47/microsoft.web.webview2.1.0.3800.47.nupkg
fetch WebView2-Rust-LICENSE 0dcf41516e608bbcb6cdc5229feb7b86fe4a643b85e7df251133c93408fdac73 \
  https://raw.githubusercontent.com/wravery/webview2-rs/edc2caf886175ccaebe86078c9cfe1ae2a187328/LICENSE
mingw=https://raw.githubusercontent.com/mingw-w64/mingw-w64/6bbf64ca2c67b4571e8bd46024f6cdfe2f9c4875
fetch mingw-COPYING 99a69660981156c21336fdb5661f89341b013c94e4bf9e1c7467b4745718397f "$mingw/COPYING"
fetch mingw-mingw-w64-libraries-winpthreads-COPYING 63263614cdd29f2f93cba85e992f041b31f9fc7b4033692f31269489a8a1b177 "$mingw/mingw-w64-libraries/winpthreads/COPYING"

cargo metadata --manifest-path src-tauri/Cargo.toml --locked --format-version 1 --filter-platform "$target" > "$TMPDIR/metadata.json"
python3 - "$bin" "$TMPDIR" "$(rustc --print sysroot)" "$release" <<'PY'
from pathlib import Path
import json, os, re, subprocess, sys
from zipfile import ZipFile, ZIP_DEFLATED

bin_dir, cache, rust, release = map(Path, sys.argv[1:])
llvm = Path(os.environ["LLVM_HOME"])
exe, loader = bin_dir/"herness.exe", bin_dir/"WebView2Loader.dll"
files = {"Herness.exe": exe, loader.name: loader, "WINDOWS.md": Path("WINDOWS.md")}
tools = {p.name.lower(): p for p in (llvm/"x86_64-w64-mingw32/bin").glob("*.dll")}
windows = set("""kernel32 ole32 shlwapi comctl32 user32 gdi32 dwmapi bcryptprimitives shell32 combase
imm32 advapi32 ntdll msimg32 oleaut32 userenv version bcrypt crypt32 ws2_32 secur32 ucrtbase
winhttp wininet iphlpapi propsys shcore uxtheme rpcrt4 msvcrt setupapi comdlg32""".split())
queue = [exe, loader]
while queue:
    path = queue.pop()
    imports = subprocess.check_output(["llvm-objdump","-p",path], text=True)
    if "file format coff-x86-64" not in imports:
        sys.exit(f"Expected x64 PE binary: {path.name}")
    for dll in re.findall(r"DLL Name:\s*(\S+)", imports):
        name = dll.lower()
        if name in tools:
            item = tools[name]
            if item.name not in files:
                files[item.name] = item
                queue.append(item)
        elif name != loader.name.lower() and not name.startswith("api-ms-win-") and name[:-4] not in windows:
            sys.exit(f"Review new dependency before distribution: {dll}")

licenses = {
    "LLVM.txt": llvm/"LICENSE.TXT",
    "MinGW.txt": cache/"mingw-COPYING",
    "winpthreads.txt": cache/"mingw-mingw-w64-libraries-winpthreads-COPYING",
    "WebView2-Rust.txt": cache/"WebView2-Rust-LICENSE",
    "Rust-library.html": rust/"share/doc/rust/COPYRIGHT-library.html",
    "frontend.txt": Path("dist/licenses.txt"),
    "MPL-2.0.txt": Path("node_modules/dompurify/LICENSE-MPL"),
}
with ZipFile(cache/"webview2.nupkg") as sdk:
    if sdk.read("build/native/x64/WebView2Loader.dll") != loader.read_bytes():
        sys.exit("WebView2 changed. Update the SDK version, checksums and notices.")
    for name in ("LICENSE.txt","NOTICE.txt"):
        licenses["WebView2-"+name] = sdk.read(name)

# Include available notices and a source link for every dependency in this target's graph.
records = []
for pkg in json.loads((cache/"metadata.json").read_text())["packages"]:
    if not pkg["source"]:
        continue
    name, version = pkg["name"], pkg["version"]
    records.append(f"{name} {version} · {pkg['license']} · https://crates.io/crates/{name}/{version}")
    folder = Path(pkg["manifest_path"]).parent
    for f in folder.iterdir():
        if f.is_file() and f.name.lower().startswith(("license","licence","copying","notice")):
            licenses[f"crates/{name}-{version}/{f.name}"] = f
licenses["Herness-LICENSE.txt"] = Path("LICENSE")
licenses["Herness-NOTICE.txt"] = Path("NOTICE")
licenses["Rust-crates.txt"] = ("\n".join(records)+"\n").encode()
files.update({"licenses/"+k:v for k,v in licenses.items()})
output = release/"Herness-Windows-x64.zip"
output.parent.mkdir(parents=True, exist_ok=True)
tmp = cache/"Herness-Windows-x64.zip.tmp"
with ZipFile(tmp,"w",compression=ZIP_DEFLATED) as z:
    for name,src in sorted(files.items()):
        z.writestr("Herness/"+name,src if isinstance(src,bytes) else src.read_bytes())
with ZipFile(tmp) as z:
    if z.testzip() is not None:
        sys.exit("Archive failed integrity verification")
tmp.replace(output)
print(output, " · ", ", ".join(p for p in files if p.lower().endswith((".exe",".dll"))))
PY
shasum -a 256 "$release/Herness-Windows-x64.zip"
