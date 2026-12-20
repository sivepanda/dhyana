#!/bin/sh
# Dhanya: fetch CEF 158.0.7 (branch 8127, 8900448) + Chromium 158.0.8127.108 sources, no build.
cd "$(dirname "$0")"
exec python3 automate/automate-git.py \
  --download-dir="$PWD/chromium_git" --depot-tools-dir="$PWD/depot_tools" \
  --branch=8127 --checkout=8900448 --x64-build \
  --no-chromium-history --no-build --no-distrib
