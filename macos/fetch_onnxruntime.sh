#!/bin/bash
# onnxruntime for macOS (arm64): libonnxruntime.dylib + the C headers from Microsoft's NuGet package
# Microsoft.ML.OnnxRuntime (the same version as onnxruntime-node in package.json), into macos/Vendor/onnxruntime/.
#
# Why NuGet: github.com/microsoft/onnxruntime-swift-package-manager was removed on 2026-11-18, and the binary its
# Package.swift points at (download.onnxruntime.ai) no longer has a valid TLS certificate. The package is pinned by
# SHA-256 (checked against NuGet's own SHA-512 packageHash when the pin was set). Called by macos/build.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
VER=1.31.1
SHA256=6871ccbc97f3d5bdb4095a1dcec33aa78d56f6ed8de5980ef5fa1d9f2e7c679a
PKG=third_party/onnxruntime/microsoft.ml.onnxruntime.$VER.nupkg
OUT=macos/Vendor/onnxruntime

if [ -f "$OUT/VERSION" ] && [ "$(cat "$OUT/VERSION")" = "$VER" ] && [ -d "$OUT/licenses" ]; then exit 0; fi
mkdir -p "$(dirname "$PKG")"
if [ ! -f "$PKG" ] || [ "$(shasum -a 256 "$PKG" | cut -d' ' -f1)" != "$SHA256" ]; then
  echo "onnxruntime $VER: изтеглям от nuget.org (~150 MB)"
  curl -fL --retry 3 -o "$PKG.part" "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/$VER/microsoft.ml.onnxruntime.$VER.nupkg"
  got=$(shasum -a 256 "$PKG.part" | cut -d' ' -f1)
  if [ "$got" != "$SHA256" ]; then rm -f "$PKG.part"; echo "onnxruntime: грешен sha256 ($got)" >&2; exit 1; fi
  mv "$PKG.part" "$PKG"
fi
rm -rf "$OUT"
mkdir -p "$OUT/lib" "$OUT/include"
tmp=$(mktemp -d)
unzip -q "$PKG" 'runtimes/osx-arm64/native/libonnxruntime.dylib' 'build/native/include/*' LICENSE ThirdPartyNotices.txt -d "$tmp"
# the install name is @rpath/libonnxruntime.1.dylib: keep that file name
cp "$tmp/runtimes/osx-arm64/native/libonnxruntime.dylib" "$OUT/lib/libonnxruntime.1.dylib"
cp "$tmp"/build/native/include/*.h "$OUT/include/"
# MIT: the notices go with the dylib, into BGMTTS.app/Contents/Resources/licenses/ (project.yml)
mkdir -p "$OUT/licenses"
cp "$tmp/LICENSE" "$OUT/licenses/onnxruntime-LICENSE.txt"
cp "$tmp/ThirdPartyNotices.txt" "$OUT/licenses/onnxruntime-ThirdPartyNotices.txt"
rm -rf "$tmp"
echo "$VER" >"$OUT/VERSION"
echo "onnxruntime $VER -> $OUT"
