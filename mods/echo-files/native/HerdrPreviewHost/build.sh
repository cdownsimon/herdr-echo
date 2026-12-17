#!/bin/sh
set -eu

UNIVERSAL=0
if [ "${1:-}" = "--universal" ]; then
  UNIVERSAL=1
  shift
fi

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
OUT_APP="${1:?usage: build.sh [--universal] <output.app>}"

case "$OUT_APP" in
  ""|"/"|"."|".."|*..*|*.app/*)
    echo "Refusing unsafe output bundle path: $OUT_APP" >&2
    exit 2
    ;;
  *.app)
    OUT_BASE="$(basename "$OUT_APP")"
    if [ "$OUT_BASE" = ".app" ] || [ -z "$OUT_BASE" ]; then
      echo "Refusing empty bundle name: $OUT_APP" >&2
      exit 2
    fi
    ;;
  *)
    echo "Output path must end with .app: $OUT_APP" >&2
    exit 2
    ;;
esac

EXPECTED_BUNDLE_ID="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$SRC_DIR/Info.plist" 2>/dev/null || true)"
if [ -z "$EXPECTED_BUNDLE_ID" ]; then
  echo "Unable to read CFBundleIdentifier from $SRC_DIR/Info.plist" >&2
  exit 2
fi

if [ -L "$OUT_APP" ]; then
  echo "Refusing symlink destination: $OUT_APP" >&2
  exit 2
fi

if [ -e "$OUT_APP" ]; then
  if [ ! -d "$OUT_APP" ] || [ ! -f "$OUT_APP/Contents/Info.plist" ] || [ -L "$OUT_APP/Contents/Info.plist" ]; then
    echo "Refusing to overwrite non-HerdrPreviewHost destination: $OUT_APP" >&2
    exit 2
  fi
  ACTUAL_BUNDLE_ID="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$OUT_APP/Contents/Info.plist" 2>/dev/null || true)"
  if [ "$ACTUAL_BUNDLE_ID" != "$EXPECTED_BUNDLE_ID" ]; then
    echo "Refusing to overwrite bundle with unexpected identifier ($ACTUAL_BUNDLE_ID != $EXPECTED_BUNDLE_ID): $OUT_APP" >&2
    exit 2
  fi
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "swiftc not found; install Xcode Command Line Tools to enable native preview." >&2
  exit 127
fi

OUT_PARENT="$(dirname "$OUT_APP")"
mkdir -p "$OUT_PARENT"
WORKDIR="$(mktemp -d "${OUT_PARENT}/.herdr-preview-build.XXXXXX")"
STAGE="$WORKDIR/stage.app"
BACKUP="$WORKDIR/backup.app"
PRESERVE_BACKUP=0
cleanup_build() {
  if [ "$PRESERVE_BACKUP" = "1" ] && [ -e "$BACKUP" ]; then
    rm -rf "$STAGE"
    echo "Preserved unrestored previous bundle at: $BACKUP" >&2
  else
    rm -rf "$WORKDIR"
  fi
}
trap cleanup_build EXIT
mkdir -p "$STAGE/Contents/MacOS" "$STAGE/Contents/Resources/web"
cp "$SRC_DIR/Info.plist" "$STAGE/Contents/Info.plist"
cp "$SRC_DIR/web/index.html" \
   "$SRC_DIR/web/preview.css" \
   "$SRC_DIR/web/preview.js" \
   "$SRC_DIR/web/notebook-code.js" \
   "$SRC_DIR/web/data-views.js" \
   "$SRC_DIR/web/mermaid-dark.json" \
   "$SRC_DIR/web/mermaid-light.json" \
   "$STAGE/Contents/Resources/web/"

YAML_TOML_SRC="$SRC_DIR/../../yaml-toml.js"
if [ -f "$YAML_TOML_SRC" ]; then
  {
    printf '(() => {\n"use strict";\n'
    sed 's/^export //' "$YAML_TOML_SRC"
    printf '\nwindow.__herdrYamlToml = { parseYaml, parseToml };\n})();\n'
  } > "$STAGE/Contents/Resources/web/yaml-toml-bundle.js"
else
  printf 'window.__herdrYamlToml = null;\n' > "$STAGE/Contents/Resources/web/yaml-toml-bundle.js"
fi

compile_target() {
  TARGET="$1"
  OUT_BIN="$2"
  swiftc -O -j 4 -target "$TARGET" \
    -framework AppKit -framework CoreGraphics -framework QuartzCore -framework Foundation \
    -framework PDFKit -framework AVKit -framework AVFoundation -framework QuickLookUI -framework WebKit \
    "$SRC_DIR/Host.swift" \
    "$SRC_DIR/GlassFindBar.swift" \
    "$SRC_DIR/PdfSlotView.swift" \
    "$SRC_DIR/MediaSlotView.swift" \
    "$SRC_DIR/QuickLookSlotView.swift" \
    "$SRC_DIR/WebSlotView.swift" \
    "$SRC_DIR/main.swift" \
    -o "$OUT_BIN"
}

if [ "$UNIVERSAL" = "1" ]; then
  compile_target "arm64-apple-macos13.0" "$STAGE/Contents/MacOS/HerdrPreviewHost.arm64"
  compile_target "x86_64-apple-macos13.0" "$STAGE/Contents/MacOS/HerdrPreviewHost.x86_64"
  lipo -create \
    "$STAGE/Contents/MacOS/HerdrPreviewHost.arm64" \
    "$STAGE/Contents/MacOS/HerdrPreviewHost.x86_64" \
    -output "$STAGE/Contents/MacOS/HerdrPreviewHost"
  rm -f "$STAGE/Contents/MacOS/HerdrPreviewHost.arm64" "$STAGE/Contents/MacOS/HerdrPreviewHost.x86_64"
else
  ARCH="$(uname -m)"
  if [ "$ARCH" = "x86_64" ]; then
    TARGET="x86_64-apple-macos13.0"
  else
    TARGET="arm64-apple-macos13.0"
  fi
  compile_target "$TARGET" "$STAGE/Contents/MacOS/HerdrPreviewHost"
fi

codesign --force --sign - "$STAGE" >/dev/null 2>&1
if [ -e "$OUT_APP" ]; then
  mv "$OUT_APP" "$BACKUP"
  PRESERVE_BACKUP=1
fi
if mv "$STAGE" "$OUT_APP"; then
  PRESERVE_BACKUP=0
  rm -rf "$WORKDIR"
else
  if [ "$PRESERVE_BACKUP" = "1" ] && [ -e "$BACKUP" ] && [ ! -e "$OUT_APP" ]; then
    if mv "$BACKUP" "$OUT_APP"; then
      PRESERVE_BACKUP=0
    fi
  fi
  exit 1
fi
trap - EXIT
