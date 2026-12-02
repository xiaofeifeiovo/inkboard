#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
build=/tmp/inkboard-stage2-golden
mkdir -p "$build/tmp"
work=$(mktemp -d "$build/tmp/export.XXXXXX")
trap 'rm -rf "$work"' EXIT
swiftc -swift-version 5 -O -module-cache-path "$build/tmp/module-cache" -emit-library -emit-module -module-name InkboardCore \
  -emit-module-path "$work/InkboardCore.swiftmodule" Sources/InkboardCore/*.swift -o "$work/libInkboardCore.dylib"
# Compile the app's actual defaults without linking the settings UI and its dependencies.
{
  echo 'enum AppPromptDefaults {'
  sed -n '/static let defaultFormulaPrompt = """/,/^ *"""$/p; /static let defaultDocumentPrompt = """/,/^ *"""$/p' Sources/Inkboard/AISettings.swift
  echo '}'
} > "$work/Defaults.swift"
cp cross-platform/golden/tools/export_stage2_golden.swift "$work/main.swift"
swiftc -swift-version 5 -O -module-cache-path "$build/tmp/module-cache" -I "$work" -L "$work" -lInkboardCore \
  -Xlinker -rpath -Xlinker "$work" "$work/main.swift" "$work/Defaults.swift" -o "$work/export"
SWIFT_DETERMINISTIC_HASHING=1 "$work/export"
