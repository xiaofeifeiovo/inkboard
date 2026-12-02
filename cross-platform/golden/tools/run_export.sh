#!/bin/bash
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
cd "$root"
build=${INKBOARD_GOLDEN_BUILD_DIR:-/tmp/inkboard-golden}
mkdir -p "$build" cross-platform/golden/fixtures
swiftc -swift-version 5 -O -emit-library -emit-module -module-name InkboardCore \
  -emit-module-path "$build/InkboardCore.swiftmodule" Sources/InkboardCore/*.swift -o "$build/libInkboardCore.dylib"
swiftc -swift-version 5 -O -I "$build" -L "$build" -lInkboardCore \
  -Xlinker -rpath -Xlinker "$build" cross-platform/golden/tools/export_golden.swift -o "$build/export_golden"
SWIFT_DETERMINISTIC_HASHING=1 "$build/export_golden"
