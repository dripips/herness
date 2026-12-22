#!/usr/bin/env bash
# Run after npm run tauri build -- --bundles app on Apple Silicon.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -x "$PWD/.tools/cargo/bin/cargo" ]]; then
  export CARGO_HOME="$PWD/.tools/cargo" RUSTUP_HOME="$PWD/.tools/rustup"
  export PATH="$CARGO_HOME/bin:$PATH"
fi
command -v cargo >/dev/null || { echo "Install Rust and Cargo first." >&2; exit 1; }
version=$(python3 scripts/source.py --version)
bundle=src-tauri/target/release/bundle/macos/Herness.app
release="$PWD/releases/$version"
archive=Herness-macOS-Apple-Silicon.zip
test -d "$bundle" || { echo "Build the Tauri app first" >&2; exit 1; }
test "$(plutil -extract CFBundleShortVersionString raw "$bundle/Contents/Info.plist")" = "$version" ||
  { echo "Bundle and package.json versions differ. Rebuild the app." >&2; exit 1; }
lipo "$bundle/Contents/MacOS/herness" -verify_arch arm64

mkdir -p "$release"
stage=$(mktemp -d "$release/.mac-package.XXXXXXXX")
cleanup() {
  if [[ -d "$stage/previous.app" && ! -e "$release/Herness.app" ]]; then
    mv "$stage/previous.app" "$release/Herness.app"
  fi
  python3 -c "import shutil,sys; shutil.rmtree(sys.argv[1])" "$stage"
}
trap cleanup EXIT
app="$stage/Herness.app"
ditto "$bundle" "$app"
resources="$app/Contents/Resources"
mkdir -p "$resources"
cargo metadata --manifest-path src-tauri/Cargo.toml --locked --format-version 1 \
  --filter-platform aarch64-apple-darwin > "$stage/metadata.json"
python3 - "$stage/metadata.json" > "$resources/ThirdPartyNotices.txt" <<'PY'
import json
import sys
from pathlib import Path

for name in ("dist/licenses.txt", "node_modules/dompurify/LICENSE-MPL"):
    print(Path(name).read_text(encoding="utf-8"))
packages = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))["packages"]
for pkg in sorted(packages, key=lambda p: (p["name"], p["version"])):
    if not pkg["source"]:
        continue
    name, version = pkg["name"], pkg["version"]
    print(f"\n---\n{name} {version} · {pkg['license'] or 'See source'}")
    print(f"https://crates.io/crates/{name}/{version}\n")
    for path in sorted(Path(pkg["manifest_path"]).parent.iterdir()):
        if path.is_file() and path.name.lower().startswith(("license", "licence", "copying", "notice")):
            print(path.read_text(encoding="utf-8", errors="replace"))
PY
cp "$(rustc --print sysroot)/share/doc/rust/COPYRIGHT-library.html" "$resources/Rust-library.html"
cp LICENSE NOTICE "$resources/"
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
ditto -ck --norsrc --noextattr --keepParent "$app" "$stage/$archive"
unzip -tq "$stage/$archive"

# Stage before replacing an older package so stale bundle files cannot carry over.
if [[ -e "$release/Herness.app" ]]; then
  mv "$release/Herness.app" "$stage/previous.app"
fi
mv "$app" "$release/Herness.app"
mv "$stage/$archive" "$release/$archive"
shasum -a 256 "$release/$archive"

# Keep a single launch path across updates without replacing previous builds.
python3 - "$release" "$stage" <<'PY'
from pathlib import Path
import sys
release, stage = map(Path, sys.argv[1:])
latest = release.parent / "Latest"
if latest.is_symlink() or not latest.exists():
    pending = stage / "Latest"
    pending.symlink_to(release.name, target_is_directory=True)
    pending.replace(latest)
PY
