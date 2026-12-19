#!/bin/sh
set -eu
TESTS_DIR="$(cd "$(dirname "$0")" && pwd)"
SRC_DIR="$(cd "$TESTS_DIR/.." && pwd)"
BIN="/tmp/herdr-preview-host-tests.$$"
trap 'rm -f "$BIN"' EXIT
swiftc -Onone -framework AppKit -framework CoreGraphics -framework Foundation \
  "$SRC_DIR/Host.swift" \
  "$TESTS_DIR/main.swift" \
  -o "$BIN"
"$BIN"
