#!/usr/bin/env bash
# Download and unpack the CEF minimal binary distribution used by the spike.
# Usage: scripts/fetch-cef.sh   (run from anywhere)
set -euo pipefail
CEF_VERSION="158.0.7+g8900448+chromium-158.0.8127.108"
CEF_SHA1="8254a68ce46a6eff19c76ad964dcab5f5d50b02d"
NAME="cef_binary_${CEF_VERSION}_linux64_minimal"
DIR="$(cd "$(dirname "$0")/.." && pwd)/third_party"
mkdir -p "$DIR"
cd "$DIR"
if [ -d "$NAME" ]; then echo "already present: $DIR/$NAME"; exit 0; fi
URL="https://cef-builds.spotifycdn.com/${NAME//+/%2B}.tar.bz2"
curl -fL --retry 3 -o "$NAME.tar.bz2" "$URL"
echo "$CEF_SHA1  $NAME.tar.bz2" | sha1sum -c -
tar xjf "$NAME.tar.bz2"
rm "$NAME.tar.bz2"
ln -sfn "$NAME" cef
echo "unpacked to $DIR/$NAME (symlink: $DIR/cef)"
