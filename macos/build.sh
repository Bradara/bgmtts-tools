#!/bin/bash
# Build the macOS voice: models -> Xcode project -> BGMTTS.app (with BgmttsVoice.appex inside).
#
#   macos/build.sh             build into macos/build/
#   macos/build.sh --install   also copy to /Applications, start it once and show what the system registered
#   macos/build.sh --release   also pack dist/bgmtts-macos-<version>.zip for GitHub Releases
#                              (version: package.json, or BGMTTS_VERSION=0.4.0 macos/build.sh --release)
#
# Signing: ad hoc ("Sign to Run Locally") by default. With a free Apple ID added in Xcode > Settings > Accounts,
# BGMTTS_TEAM=<team id> macos/build.sh signs with that personal team instead.
# Output of xcodebuild: macos/build/xcodebuild.log (send the errors from there).
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
OUT="$ROOT/macos/build"
mkdir -p "$OUT"

need() { command -v "$1" >/dev/null || { echo "липсва $1: $2" >&2; exit 1; }; }
need node "brew install node"
need python3 "xcode-select --install"
need xcodegen "brew install xcodegen"
need xcodebuild "инсталирай Xcode от App Store и пусни: sudo xcode-select -s /Applications/Xcode.app"
# xcodebuild exists with the Command Line Tools too, but works only with the full Xcode selected
if ! xcodebuild -version >/dev/null 2>&1; then
  echo "xcodebuild не работи: активна е папката $(xcode-select -p), а трябва пълният Xcode." >&2
  echo "Инсталирай Xcode от App Store, после:" >&2
  echo "  sudo xcode-select -s /Applications/Xcode.app/Contents/Developer" >&2
  echo "  sudo xcodebuild -license accept" >&2
  echo "  xcodebuild -runFirstLaunch" >&2
  exit 1
fi

echo "== 1/4 модели и frontend"
[ -d node_modules ] || npm install
# always: fetch_upstream skips files it already has (checked by sha256), build_assets is quick
python3 -I scripts/fetch_upstream.py | grep -v "^  ok" || true
python3 -I scripts/build_assets.py
VERSION=${BGMTTS_VERSION:-$(node -p "require('./package.json').version")}
node scripts/build_mac.mjs --check

echo "== 2/4 onnxruntime и Xcode проект"
macos/fetch_onnxruntime.sh
(cd macos && xcodegen generate --quiet)

echo "== 3/4 xcodebuild (дневник: macos/build/xcodebuild.log)"
SIGN=()
if [ -n "${BGMTTS_TEAM:-}" ]; then
  SIGN=(CODE_SIGN_STYLE=Automatic CODE_SIGN_IDENTITY="Apple Development" DEVELOPMENT_TEAM="$BGMTTS_TEAM" -allowProvisioningUpdates)
fi
set +e
xcodebuild -project macos/BGMTTS.xcodeproj -scheme BGMTTS -configuration Release \
  -destination 'platform=macOS,arch=arm64' -derivedDataPath "$OUT/dd" MARKETING_VERSION="$VERSION"   ${SIGN[@]+"${SIGN[@]}"} build \
  >"$OUT/xcodebuild.log" 2>&1
status=$?
set -e
if [ $status -ne 0 ]; then
  echo "xcodebuild FAILED ($status). Грешките:" >&2
  grep -E "error:|fatal error|BUILD FAILED" "$OUT/xcodebuild.log" | sort -u | head -40 >&2
  exit $status
fi
APP="$OUT/dd/Build/Products/Release/BGMTTS.app"
rm -rf "$OUT/BGMTTS.app"
ditto "$APP" "$OUT/BGMTTS.app"
echo "OK: $OUT/BGMTTS.app ($(du -sh "$OUT/BGMTTS.app" | cut -f1))"
codesign -dv "$OUT/BGMTTS.app/Contents/PlugIns/BgmttsVoice.appex" 2>&1 | grep -E "Identifier|Signature|TeamIdentifier" || true

if [[ "${1:-}" == "--release" ]]; then
  mkdir -p "$ROOT/dist"
  ZIP="$ROOT/dist/bgmtts-macos-$VERSION.zip"
  rm -f "$ZIP"
  ditto -c -k --sequesterRsrc --keepParent "$OUT/BGMTTS.app" "$ZIP"
  echo "release: $ZIP ($(du -h "$ZIP" | cut -f1)); sha256: $(shasum -a 256 "$ZIP" | cut -d' ' -f1)"
  exit 0
fi

echo "== 4/4 инсталиране"
if [[ "${1:-}" != "--install" ]]; then
  echo "пропуснато (macos/build.sh --install)"
  exit 0
fi
pkill -x BGMTTS 2>/dev/null || true
rm -rf /Applications/BGMTTS.app
ditto "$OUT/BGMTTS.app" /Applications/BGMTTS.app
# register the extension with the system (opening the app does it too)
pluginkit -a /Applications/BGMTTS.app/Contents/PlugIns/BgmttsVoice.appex || true
open /Applications/BGMTTS.app
sleep 3
echo "-- pluginkit:"
pluginkit -mAvvv -i io.github.bradara.bgmtts.voice 2>&1 || echo "(не е регистриран)"
echo "-- auval:"
auval -s ausp 2>/dev/null | grep -E "^ausp bgmt Brdr" || echo "(ausp bgmt Brdr не е регистриран)"
auval -v ausp bgmt Brdr 2>&1 | tail -5 || true
