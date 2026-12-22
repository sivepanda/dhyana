#!/usr/bin/env bash
# Re-run every M0 experiment. Opens a few short-lived windows on your desktop.
# Results land in out/<experiment>/ (spike.log, PNGs, cef_debug.log).
set -uo pipefail
cd "$(dirname "$0")/.."
BIN=build/Release/cef_spike
[ -x "$BIN" ] || { echo "build first: cmake -S . -B build -G Ninja && ninja -C build"; exit 1; }
PORT=8765
python3 -I scripts/serve.py "$PORT" 2>/dev/null & SERVER=$!
trap 'kill $SERVER 2>/dev/null' EXIT
sleep 0.5
U=http://localhost:$PORT
run() { local name=$1; shift; echo "== $name"; rm -rf "out/$name"; mkdir -p out
        timeout 120 "$BIN" --spike-out="out/$name" "$@" > "out/$name.stderr" 2>&1
        echo "   exit=$? log=out/$name/spike.log"; }

# Q1: dmabuf frames (OnAcceleratedPaint) and the OnPaint fallback.
run paint-ozone-wayland     --spike-url=$U/anim.html --spike-script=paint --ozone-platform=wayland
run paint-ozone-headless    --spike-url=$U/anim.html --spike-script=paint --ozone-platform=headless
run paint-ozone-x11         --spike-url=$U/anim.html --spike-script=paint --ozone-platform=x11
GDK_BACKEND=x11 run paint-all-x11 --spike-url=$U/anim.html --spike-script=paint --ozone-platform=x11
run onpaint-ozone-wayland   --spike-url=$U/anim.html --spike-script=paint --ozone-platform=wayland --spike-no-shared-texture
run gpu-ozone-wayland       --spike-url=chrome://gpu --spike-script=gpu --ozone-platform=wayland --spike-no-shared-texture
# Q2: GLib-driven external message pump, idle and with simulated Gecko load.
run pump-idle   --spike-url=$U/anim.html --spike-script=pump --spike-dump-frames=0 --ozone-platform=x11
run pump-busy8  --spike-url=$U/anim.html --spike-script=pump --spike-dump-frames=0 --ozone-platform=x11 --spike-busy-ms=8
# Q3: device choosers.
run devices         --spike-url=$U/devices.html --spike-script=devices --spike-dump-frames=0 --ozone-platform=x11
run devices-btflag  --spike-url=$U/devices.html --spike-script=devices --spike-dump-frames=0 --ozone-platform=x11 --enable-experimental-web-platform-features
# Q4: user agent / client hints, then Google's sign-in page (no credentials).
run ua-default      --spike-url=$U/headers --spike-script=ua --spike-dump-frames=0 --ozone-platform=x11
run google-defaultua --spike-url=https://accounts.google.com/ --spike-script=google --spike-dump-frames=0 --ozone-platform=x11
run google-explicitua --spike-url=https://accounts.google.com/ --spike-script=google --spike-dump-frames=0 --ozone-platform=x11 \
  "--spike-ua=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"
# Q5: input and IME.
run input --spike-url=$U/input.html --spike-script=input --spike-dump-frames=0 --ozone-platform=x11
# Sandbox status.
run sandbox --spike-url=chrome://sandbox --spike-script=gpu --spike-dump-frames=0 --ozone-platform=x11
