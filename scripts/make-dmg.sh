#!/bin/bash
# Build the disk image people are sent: the app, an install helper, and a
# note on what to do when macOS refuses to open an unsigned app.
set -e
cd "$(dirname "$0")/.."
bundle="src-tauri/target/release/bundle"
stage="$(mktemp -d)"
cp -R "$bundle/macos/Screen Pop.app" "$stage/"
cp scripts/installer/* "$stage/"
{ printf '<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0">'; cat docs/guide.html; printf '</body></html>'; } > "$stage/설치와 사용법.html"
hdiutil create -volname "Screen Pop" -srcfolder "$stage" -ov -format UDZO "$bundle/Screen Pop.dmg"
rm -rf "$stage"
