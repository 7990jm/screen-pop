#!/bin/bash
# Build the disk image people are sent: the app, an install helper, and a
# note on what to do when macOS refuses to open an unsigned app.
set -e
cd "$(dirname "$0")/.."
bundle="src-tauri/target/release/bundle"
stage="$(mktemp -d)"
cp -R "$bundle/macos/Screen Pop.app" "$stage/"
cp scripts/installer/* "$stage/"
hdiutil create -volname "Screen Pop" -srcfolder "$stage" -ov -format UDZO "$bundle/Screen Pop.dmg"
rm -rf "$stage"
