#!/bin/sh
# Compile the AVFoundation helper for Apple Silicon and Intel. Needs the Xcode command line tools (xcode-select --install).
set -e
cd "$(dirname "$0")/../../native/macos"
mkdir -p bin
for arch in arm64 x86_64; do
  swiftc -O -swift-version 5 -parse-as-library -target $arch-apple-macos13.0 vjmedia.swift -o bin/vjmedia-$arch &
  pids="$pids $!"
done
for p in $pids; do wait $p; done
lipo -create bin/vjmedia-arm64 bin/vjmedia-x86_64 -output bin/vjmedia
