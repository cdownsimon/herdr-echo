#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mkdir -p Browser.app/Contents/MacOS
swiftc -O -target arm64-apple-macos13.0 native/Host.swift native/Pool.swift native/main.swift -o Browser.app/Contents/MacOS/Browser
codesign --force --sign - Browser.app
