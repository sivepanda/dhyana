#!/bin/sh
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
#
# Checks Blink tabs' zero-copy frame path on a Wayland desktop with a GPU,
# and compares scrolling with a Gecko tab. Needs a built tree
# (npm run build) and a Wayland session; run from the repository root:
#
#   sh src/zen/tests/engine_tabs_blink/gpu-check.sh
#
# A browser window opens for each run (about a minute in all); leave it
# alone. Full logs go to $OUT (default /tmp/dhanya-gpu-check).
#
# Runs:
#   gecko             a Gecko tab, default compositor
#   blink-shm         a Blink tab, CPU frames (the X11 / fallback path)
#   blink-dmabuf      a Blink tab, GPU frames, default compositor
#   blink-native      GPU frames with WebRender's native (Wayland layer)
#                     compositor: is the page on its own subsurface?
#   gecko-native      a Gecko tab with the native compositor (regressions?)
#   blink-native-gpu  as blink-native, with Gecko's GPU process (the
#                     supported way to get the native compositor on Wayland)
# and, only if GPU frames failed, blink-linear (LINEAR dmabufs).

OUT=${OUT:-/tmp/dhanya-gpu-check}
mkdir -p "$OUT"
BLINK=engine_tabs_blink/browser_blink_perf.js
GECKO=engine_tabs_blink/browser_gecko_scroll_perf.js
NATIVE="--setpref=gfx.webrender.compositor.force-enabled=true"
PROMOTION="--setpref=gfx.webrender.debug.surface-promotion-logging=true"
LOGS="ZenCefHost:5,WidgetCompositor:4,webrender::tile_cache:3"

if [ -z "${WAYLAND_DISPLAY:-}" ]; then
  echo "Not a Wayland session (WAYLAND_DISPLAY is empty): native layers need one."
fi

# run NAME TEST [ENV=VALUE...] [-- MOCHITEST ARGS...]
run() {
  name=$1
  test=$2
  shift 2
  envs=""
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do
    envs="$envs $1"
    shift
  done
  [ "${1:-}" = "--" ] && shift
  echo "== $name"
  # shellcheck disable=SC2086
  env $envs MOZ_LOG="$LOGS" npm test -- "$test" "$@" >"$OUT/$name.log" 2>&1
  log="$OUT/$name.log"
  grep -E "PERF|rendering at|dmabuf frames don't work|can't import dmabuf" "$log" |
    grep -v "changed preference" | sed -e 's/^ *[0-9:.]* //' -e 's/^GECKO([0-9]*) //'
  # Our dmabuf slots have uids from 0x70000000 (1879048192) up.
  attached=$(grep -E "AttachExternalImage\(\) host \[DMABuf\]" "$log" |
    grep -cE "UID 18[0-9]{8}")
  if grep -q "AttachExternalImage\|NativeLayerRootWayland" "$log"; then
    echo "native layers: in use; page dmabufs attached to their own layer: $attached times"
  fi
  failures=$(grep -E "Surface promotion of prim" "$log" | sed -e 's/.*with: //' | sort | uniq -c)
  [ -n "$failures" ] && echo "surface promotion failures:" && echo "$failures"
  grep -E "^\s+(Passed|Failed):" "$log" | tr -s ' \t' ' '
  echo
}

run gecko "$GECKO"
run blink-shm "$BLINK"
run blink-dmabuf "$BLINK" DHANYA_BLINK_DMABUF=1
if grep -qE "^\s+Failed: [1-9]" "$OUT/blink-dmabuf.log"; then
  run blink-linear "$BLINK" DHANYA_BLINK_DMABUF=1 DHANYA_CEF_DMABUF_LINEAR=1
fi
run blink-native "$BLINK" DHANYA_BLINK_DMABUF=1 -- "$NATIVE" "$PROMOTION"
run gecko-native "$GECKO" -- "$NATIVE"
run blink-native-gpu "$BLINK" DHANYA_BLINK_DMABUF=1 -- \
  "--setpref=layers.gpu-process.enabled=true" "$PROMOTION"
echo "Logs: $OUT"
