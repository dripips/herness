#!/usr/bin/env python3
"""Ship Flutter sources without local Xcode/Gradle state, build products or secrets."""
from pathlib import Path
import hashlib
from zipfile import ZipFile, ZIP_DEFLATED
from source import ROOT, version

SRC = ROOT / 'mobile'
FILES = ('assets/fonts/Inter-OFL.txt', 'assets/fonts/Inter-Regular.ttf',
         'assets/fonts/Inter-Medium.ttf', 'assets/fonts/Inter-SemiBold.ttf',
         'assets/fonts/Inter-Bold.ttf', 'README.md', 'pubspec.yaml', 'pubspec.lock', '.gitignore',
         '.metadata', 'analysis_options.yaml', 'ios/Podfile', 'ios/Podfile.lock',
         'ios/.gitignore', 'ios/Flutter/AppFrameworkInfo.plist',
         'ios/Flutter/Release.xcconfig', 'ios/Flutter/Debug.xcconfig',
         'android/.gitignore', 'android/gradle.properties', 'android/build.gradle.kts',
         'android/settings.gradle.kts', 'android/app/build.gradle.kts',
         'android/gradle/wrapper/gradle-wrapper.properties')
DIRS = ('lib', 'test', 'ios/Runner', 'ios/RunnerTests', 'ios/Runner.xcodeproj',
        'ios/Runner.xcworkspace', 'android/app/src')
ALLOWED = {'.dart', '.kt', '.swift', '.h', '.plist', '.json', '.xml', '.png',
           '.storyboard', '.pbxproj', '.xcworkspacedata', '.xcsettings', '.xcscheme'}

def files():
    for name in FILES:
        yield SRC / name
    for folder in DIRS:
        for path in sorted((SRC / folder).rglob('*')):
            if (not path.is_file() or path.suffix not in ALLOWED or
                    'xcuserdata' in path.parts or path.name.startswith('GeneratedPluginRegistrant')):
                continue
            yield path

def package():
    output = ROOT / 'releases' / version() / 'Herness-Flutter-source.zip'
    output.parent.mkdir(exist_ok=True, parents=True)
    stage = output.with_suffix('.tmp')
    with ZipFile(stage, 'w', compression=ZIP_DEFLATED) as z:
        for name in ("LICENSE", "NOTICE"):
            z.write(ROOT / name, name)
        for path in files():
            if path.resolve() != path or not path.is_file():
                raise SystemExit(f'Missing source or unexpected link: {path}')
            if path.suffix not in {'.png', '.ttf'}:
                data = path.read_text()
                if '/Users/' in data or 'DEVELOPMENT_TEAM =' in data or 'BEGIN PRIVATE KEY' in data:
                    raise SystemExit(f'Local machine data in {path.name}')
            z.write(path, 'mobile/' + path.relative_to(SRC).as_posix())
    with ZipFile(stage) as z:
        if z.testzip() is not None:
            raise SystemExit('Broken Flutter archive')
    stage.replace(output)
    print(hashlib.sha256(output.read_bytes()).hexdigest(),output.name)

if __name__ == '__main__':
    package()
