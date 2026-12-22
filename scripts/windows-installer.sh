#!/usr/bin/env bash
# Package the same app already verified by scripts/windows-portable.sh.
# All installer artifacts and the Tauri tools cache stay under .tools/nsis.
set -euo pipefail
cd "$(dirname "$0")/.."
work="$PWD/.tools/nsis"
target=x86_64-pc-windows-gnullvm
version="$(python3 scripts/source.py --version)"
portable="$PWD/releases/$version/Herness-Windows-x64.zip"
[ -f "$portable" ] || { echo "Run scripts/windows-portable.sh first" >&2; exit 1; }
export CARGO_HOME="$PWD/.tools/cargo" RUSTUP_HOME="$PWD/.tools/rustup"
export CARGO_TARGET_DIR="$work/target" TMPDIR="$work/tmp" CARGO_NET_OFFLINE=true
export NSIS_PATH="$work/bin" NSISDIR="$work/share/nsis" npm_config_cache="$work/npm-cache"
export PATH="$NSIS_PATH:$CARGO_HOME/bin:$PATH"
build="$CARGO_TARGET_DIR/$target/release"
mkdir -p "$TMPDIR" "$build"
(
  cd "$work"
  printf '%s  %s\n' e7c507dc02c50a630db44948fc68ff4dea7c2bae64592d96d134952c2624ddc1 makensis-3.13.arm64_tahoe.bottle.tar.gz \
   83aede92017ac290a7f2bd606b01950cab2c0e88093d5f2dc9d2ae83bd94db96 nsis_tauri_utils.zip | shasum -a 256 -c -
)
plugin_dir="$CARGO_TARGET_DIR/.tauri/NSIS-plugins/nsis_tauri_utils-0.6.1"
mkdir -p "$plugin_dir"
unzip -o -q "$work/nsis_tauri_utils.zip" 'Plugins/*/*.dll' -d "$plugin_dir"
python3 -B - "$portable" "$build" "$work" "$version" <<'PY'
import json, sys, re
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
portable, out, work = map(Path, sys.argv[1:4])
conf = json.loads(Path("src-tauri/tauri.conf.json").read_text())
if conf["version"] != sys.argv[4]:
    sys.exit("Version mismatch")
resources = {}
def add(name, data):
    path = work / name
    path.write_bytes(data)
    resources["../.tools/nsis/" + name] = name
with ZipFile(portable) as src:
    exe = src.read("Herness/Herness.exe")
    if (Path("src-tauri/target") / out.parent.name / "release/herness.exe").read_bytes() != exe:
        sys.exit("Binaries differ, refresh Windows portable ZIP first")
    (out / "herness.exe").write_bytes(exe)
    for name in src.namelist():
        if re.fullmatch(r"Herness/[-A-Za-z0-9._+]+[.]dll", name, re.I):
            add(name.split("/")[1], src.read(name))
    if "WebView2Loader.dll" not in resources.values():
        sys.exit("Missing WebView2Loader.dll")
    for name in ("LICENSE", "NOTICE"):
        add(name + ".txt", src.read("Herness/licenses/Herness-" + name + ".txt"))
    notices = "ThirdPartyNotices.zip"
    with ZipFile(work/notices,"w",compression=ZIP_DEFLATED) as dest:
        for name in src.namelist():
            if name.startswith("Herness/licenses/"):
                dest.writestr(name[len("Herness/"):],src.read(name))
        dest.write(work/"COPYING","licenses/NSIS-COPYING.txt")
        with ZipFile(work/"nsis_tauri_utils.zip") as plugin:
            for name in ("LICENSE_APACHE-2.0","LICENSE_MIT"):
                dest.writestr(f"licenses/nsis-tauri-utils-{name}.txt",plugin.read(name))
    resources["../.tools/nsis/"+notices] = notices
(work/"bundle.json").write_text(json.dumps({"bundle":{"useLocalToolsDir":True,"resources":resources}}))
PY
npm run tauri bundle -- --target "$target" --bundles nsis --config "$work/bundle.json" --ci --no-sign
nsi="$build/nsis/x64/installer.nsi"
setup="$build/bundle/nsis/Herness_${version}_x64-setup.exe"
test -s "$setup"
grep -Fi '/oname=WebView2Loader.dll' "$nsi"
grep -Fi '/oname=ThirdPartyNotices.zip' "$nsi"
grep -F 'Call CreateOrUpdateStartMenuShortcut' "$nsi"
grep -F '!define BUNDLEID "app.herness.desktop"' "$nsi"
grep -F '!define INSTALLMODE "currentUser"' "$nsi"
grep -F '!define INSTALLWEBVIEW2MODE "downloadBootstrapper"' "$nsi"
grep -F 'SetLnkAppUserModelId "$SMPROGRAMS' "$build/nsis/x64/shortcuts.nsh"
file "$setup"
destination="$PWD/releases/$version/Herness_${version}_x64-setup.exe"
cp "$setup" "$destination"
shasum -a 256 "$destination"
