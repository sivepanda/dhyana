#!/bin/bash
# run.sh OUT: installs uBO Lite, Dark Reader, Bitwarden and React DevTools from the
# Chrome Web Store into a throwaway profile in OUT and opens pages, popups and the
# React panel. Uses the network. Pictures are in OUT/out, results in OUT/log.
# HOSTCHECK: a folder that hostcheck.sh filled (host, CEF and test objects).
# CLICK_X, CLICK2=x,y: where to click in DevTools; 857 is "Components".
O=$(realpath -m "${1:?}"); C=${HOSTCHECK:?}; H=$(dirname "$(realpath "$0")")
B=$(realpath "$H/../../../../src/zen/engines/backends/cef"); mkdir -p "$O/out"; rm -rf "$O/root"; mkdir "$O/root"
X="$HOME/.mozbuild/clang/bin/clang++ --sysroot=$HOME/.mozbuild/sysroot-x86_64-linux-gnu"
python3 "$H/make_driver.py" "$B/host/test/DhyanaCefHostTest.cpp" "$O/store.cpp" || exit 1
$X -std=c++20 -O0 -DNDEBUG=1 -I"$C" -I"$B/host" -I"$B/host/test" -I"$B/helper" -I"$C/cef" -c "$O/store.cpp" -o "$O/store.o" || exit 1
$X "$O/store.o" $(ls "$C"/o/test-*.o | grep -v DhyanaCefHostTest) -o "$O/store" -fuse-ld=lld -ldl -lpthread || exit 1
unset DISPLAY WAYLAND_DISPLAY
DHYANA_CEF_HOST_LOG=1 STORE_ROOT="$O/root/blink" timeout 300 "$O/store" --host="$C/bin/dhyana-cef-host" --verbose --out="$O/out" > "$O/log" 2>&1
echo "rc=$?"; grep -aE "STORE|timed out|not installed" "$O/log" | cut -c1-1500
