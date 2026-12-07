#!/bin/zsh
# Renders build/icon-1024.png and builds build/icon.icns (used by electron-builder).
set -euo pipefail
cd "$(dirname "$0")"
swift make-icon.swift icon-1024.png
SET=$(mktemp -d)/icon.iconset
mkdir -p "$SET"
for s in 16 32 128 256 512; do
  sips -z $s $s icon-1024.png --out "$SET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s*2)) $((s*2)) icon-1024.png --out "$SET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$SET" -o icon.icns
echo "Wrote build/icon.icns"
