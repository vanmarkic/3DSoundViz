#!/bin/sh
# Compile the AVFoundation helper. Needs the Xcode command line tools (xcode-select --install).
set -e
cd "$(dirname "$0")/../../native/macos"
mkdir -p bin
swiftc -O -swift-version 5 -parse-as-library -target arm64-apple-macos13.0 vjmedia.swift -o bin/vjmedia
