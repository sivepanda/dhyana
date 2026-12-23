#!/usr/bin/env bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Dhyana: `npm run engines:build-patched`. Builds the CEF that engines.json
# pins from source, with the patches in src/zen/engines/backends/cef/patches/,
# (named .diff because surfer applies every src/**/*.patch to Firefox)
# and packs it like CEF's own minimal distribution. Linux x86_64.
#
#   npm run engines:build-patched                 # every step
#   npm run engines:build-patched -- build pack   # only these, in this order
#
# Steps:
#   download  CEF and Chromium at the pinned version (about 100 GB)
#   patch     apply the patches, regenerate CEF's wrappers, configure
#   configure (release only) fetch PGO profiles, run gn; build does this too
#   build     compile (hours the first time; incremental after that)
#   pack      write the archive to $DHYANA_ENGINE_ARCHIVES
#             (kept if it exists; DHYANA_CEF_REPACK=1 packs it again)
#   pin       record the archive in engines.json ("patched")
#
# Two configurations, each with its own output directory:
#   dev      no LTO or PGO: much faster to build, but slower than stock CEF.
#            For development only.
#   release  the optimisations of CEF's own distributions. This is what ships.
#
# Environment:
#   DHYANA_CEF_CONFIG       dev (default) or release
#   DHYANA_CEF_SRC          source and build directory (~/dhyana-cef-src)
#   DHYANA_CEF_JOBS         parallel compile jobs (10)
#   DHYANA_ENGINE_ARCHIVES  where the archive goes, and where
#                           `npm run download:engines` looks for it
#                           (~/.local/share/dhyana/engine-archives)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PATCHES="$ROOT/src/zen/engines/backends/cef/patches"
SRC="${DHYANA_CEF_SRC:-$HOME/dhyana-cef-src}"
JOBS="${DHYANA_CEF_JOBS:-10}"
ARCHIVES="${DHYANA_ENGINE_ARCHIVES:-$HOME/.local/share/dhyana/engine-archives}"
CEF="$SRC/chromium_git/chromium/src/cef"
CONFIG="${DHYANA_CEF_CONFIG:-dev}"
# CEF's scripts always configure and pack this one.
DEV_OUT=Release_GN_x64
GN_ENV_DEV="$PATCHES/gn-env.sh"

log() { echo "[engines:build-patched] $*"; }
die() { echo "[engines:build-patched] error: $*" >&2; exit 1; }

case "$CONFIG" in
  dev) OUT="out/$DEV_OUT"; GN_ENV="$GN_ENV_DEV"; SUFFIX="" ;;
  release) OUT=out/Dhyana_Release_x64; GN_ENV="$PATCHES/gn-env-release.sh"; SUFFIX="-release" ;;
  *) die "DHYANA_CEF_CONFIG must be dev or release, not $CONFIG" ;;
esac

[[ "$(uname -sm)" == "Linux x86_64" ]] || die "only Linux x86_64 is supported"

# 158.0.7+g8900448+chromium-158.0.8127.108 -> branch 8127, commit 8900448
VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["cef"]["version"])' "$ROOT/engines.json")"
[[ "$VERSION" =~ \+g([0-9a-f]+)\+chromium-[0-9]+\.[0-9]+\.([0-9]+)\. ]] || die "can't parse CEF version $VERSION"
COMMIT="${BASH_REMATCH[1]}"
BRANCH="${BASH_REMATCH[2]}"

# Identifies the patches and build flags an archive was made with.
patch_hash() { cat "$PATCHES"/*.diff "$GN_ENV" | sha256sum | cut -c1-12; }
HASH="$(patch_hash)"
NAME="cef_binary_${VERSION}_linux64_minimal_dhyana-${HASH}${SUFFIX}"

env_setup() {
  # shellcheck source=/dev/null
  . "${1:-$GN_ENV}"
  export PATH="$SRC/depot_tools:$PATH" DEPOT_TOOLS_UPDATE=0
}

step_download() {
  mkdir -p "$SRC/automate"
  curl -fsSL -o "$SRC/automate/automate-git.py" \
    "https://raw.githubusercontent.com/chromiumembedded/cef/$COMMIT/tools/automate/automate-git.py"
  . "$PATCHES/gn-env.sh"
  python3 "$SRC/automate/automate-git.py" \
    --download-dir="$SRC/chromium_git" --depot-tools-dir="$SRC/depot_tools" \
    --branch="$BRANCH" --checkout="$COMMIT" --x64-build \
    --no-chromium-history --no-build --no-distrib
}

# CEF's hook takes a patch for applied if it can be reverted, which fails for
# CEF's own once one of ours changed the same lines. So ours are taken out
# first, the last one first, and the hook puts them back.
revert_own_chromium_patches() {
  local p
  while read -r p; do
    if (cd .. && git apply -p0 -R --check "cef/$p" 2>/dev/null); then
      (cd .. && git apply -p0 -R "cef/$p")
      log "took out $(basename "$p") to apply it again"
    fi
  done < <(git status --porcelain --untracked-files=all patch/patches |
    awk '$1 == "??" || $1 == "A" { print $2 }' | sort -r)
}

step_patch() {
  # The hook below always configures $DEV_OUT.
  env_setup "$GN_ENV_DEV"
  cd "$CEF"
  [[ "$(git rev-parse HEAD)" == "$COMMIT"* ]] || die "$CEF is not at $COMMIT; run the download step"
  # Written once the wrappers match the patches, so a failed run is resumed.
  local p f index stamp="$SRC/.dhyana-patched"
  # Patches change the same places, so none can be checked or taken out alone:
  # make the patched tree in an index of its own and copy what is different.
  index="$(mktemp -u)"
  export GIT_INDEX_FILE="$index"
  git read-tree HEAD
  for p in "$PATCHES"/*.diff; do
    git apply --cached "$p" 2>/dev/null ||
      die "$(basename "$p") does not apply to CEF $COMMIT; see UPDATING.md"
  done
  git update-index -q --refresh >/dev/null || true
  while IFS= read -r -d '' f; do
    git checkout-index -f -- "$f"
    rm -f "$stamp"
    log "updated $f"
  done < <(git diff-files --name-only -z)
  while IFS= read -r f; do
    log "note: $f is not from the patches"
  done < <(git ls-files --others --exclude-standard)
  unset GIT_INDEX_FILE
  rm -f "$index"
  # Everything below touches files, which costs a rebuild: only when needed.
  local want; want="$(cat "$PATCHES"/*.diff "$GN_ENV_DEV" | sha256sum)"
  if [[ "$(cat "$stamp" 2>/dev/null)" != "$want" || ! -f "../out/$DEV_OUT/build.ninja" ]]; then
    (cd tools && python3 translator.py --root-dir ..)
    revert_own_chromium_patches
    # The hook updates the API hashes, applies patch/patches to Chromium and
    # runs gn.
    python3 tools/gclient_hook.py
    echo "$want" > "$stamp"
  fi
}

# Configures out/Dhyana_Release_x64 with what CEF's hook would write for the
# release arguments. Keeps args.gn, and so the build, if nothing changed.
step_configure() {
  [[ "$CONFIG" == release ]] || return 0  # the patch step did it
  env_setup
  cd "$CEF/.."
  python3 tools/update_pgo_profiles.py --target=linux update \
    --gs-url-base=chromium-optimization-profiles/pgo_profiles
  python3 v8/tools/builtins-pgo/download_profiles.py download \
    --depot-tools third_party/depot_tools --check-v8-revision --quiet
  mkdir -p "$OUT"
  python3 - "$OUT/args.gn" "$DEV_OUT" <<'PY'
import os, sys
sys.path.insert(0, "cef/tools")
import gn_args
path, config = sys.argv[1:]
new = gn_args.GetConfigFileContents(gn_args.GetAllPlatformConfigs({})[config])
if not os.path.exists(path) or open(path).read() != new:
    with open(path, "w") as fh:
        fh.write(new)
PY
  gn gen "$OUT"
}

step_build() {
  (step_configure)
  env_setup
  cd "$CEF/.."
  # The CPU set also limits the threads of a ThinLTO link.
  local LIMIT=(nice -n 15 ionice -c3 taskset -c "0-$((JOBS - 1))")
  # The patched files first, so that compile errors show up early.
  "${LIMIT[@]}" autoninja -j "$JOBS" -C "$OUT" \
    obj/cef/libcef_static/device_chooser.o \
    obj/cef/libcef_static/devtools_osr_frontend.o \
    obj/cef/libcef_static/devtools_window_runner.o \
    obj/cef/libcef_dll_wrapper/permission_handler_cpptoc.o
  log "patched files compile"
  "${LIMIT[@]}" autoninja -j "$JOBS" -C "$OUT" cefsimple chrome_sandbox
}

step_pack() {
  # The name covers the CEF version, patches and flags. A new archive would have
  # another checksum and break every engines.json that pins this one.
  if [[ -f "$ARCHIVES/$NAME.tar.zst" && -z "${DHYANA_CEF_REPACK:-}" ]]; then
    log "$NAME.tar.zst exists, not packed again (DHYANA_CEF_REPACK=1 forces it)"
    return
  fi
  env_setup
  local tmp="$SRC/distrib"
  rm -rf "${tmp:?}/$NAME"* # make_distrib.py appends _minimal
  mkdir -p "$tmp" "$ARCHIVES"
  cd "$CEF/tools"
  # make_distrib.py packs $DEV_OUT; point it at this configuration's output.
  python3 - "$(basename "$OUT")" --output-dir "$tmp" --distrib-subdir "$NAME" \
    --minimal --allow-partial --ninja-build --x64-build --no-symbols \
    --no-docs --no-archive <<'PY'
import os, sys
out = sys.argv.pop(1)
path = os.path.abspath("make_distrib.py")
with open(path) as fh:
    src = fh.read()
old = "os.path.join(out_dir, 'Release' + build_dir_suffix)"
assert src.count(old) == 1, "make_distrib.py changed; see step_pack"
sys.argv[0] = path
sys.path.insert(0, os.path.dirname(path))
exec(compile(src.replace(old, f"os.path.join(out_dir, {out!r})"), path, "exec"),
     {"__name__": "__main__", "__file__": path})
PY
  local dir
  dir="$(find "$tmp" -maxdepth 1 -type d -name "$NAME*" | head -1)"
  [[ -f "$dir/Release/libcef.so" ]] || die "make_distrib.py left no Release/libcef.so in $tmp"
  grep -q CEF_HAS_DEVICE_CHOOSER "$dir/include/internal/cef_types.h" || die "the distribution is not patched"
  log "packing $NAME.tar.zst"
  tar -C "$tmp" -cf - "$(basename "$dir")" | nice -n 15 zstd -q -T"$JOBS" -10 -f -o "$ARCHIVES/$NAME.tar.zst.part"
  mv "$ARCHIVES/$NAME.tar.zst.part" "$ARCHIVES/$NAME.tar.zst"
  log "wrote $ARCHIVES/$NAME.tar.zst"
}

step_pin() {
  local f="$ARCHIVES/$NAME.tar.zst"
  [[ -f "$f" ]] || die "no $f; run the pack step"
  python3 - "$ROOT/engines.json" "$CONFIG" "$HASH" "$NAME.tar.zst" "$(stat -c %s "$f")" "$(sha256sum "$f" | cut -d' ' -f1)" <<'PY'
import json, sys
path, config, patches, name, size, sha = sys.argv[1:]
with open(path) as fh:
    pins = json.load(fh)
cef = pins["cef"]
cef["patched"] = {
    "version": cef["version"],
    "config": config,
    "patches": patches,
    "platforms": {"linux64": {"file": name, "size": int(size), "sha256": sha}},
}
with open(path, "w") as fh:
    fh.write(json.dumps(pins, indent=2) + "\n")
PY
  log "engines.json pins $NAME.tar.zst"
}

log "CEF $VERSION, patches $HASH, $CONFIG, in $SRC"
if [[ $# == 0 ]]; then set -- download patch build pack pin; fi
for step in "$@"; do
  declare -F "step_$step" >/dev/null || die "unknown step $step"
  log "== $step"
  ("step_$step")
done
