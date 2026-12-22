#!/bin/sh
# run.sh <name> <probe args...>   env: PROBE=dir with ext_probe, WORK=scratch dir
# Keeps WORK/<name>/root when KEEP=1, so a second run can test persistence.
# Each run gets its own network namespace (so runs can go in parallel and
# nothing leaves the machine) and its own process group.
set -u
# NET=1 keeps the real network.
[ -n "${NET:-}" ] && [ -z "${IN_NS:-}" ] && { export IN_NS=1; exec setsid -w "$0" "$@"; }
[ -n "${IN_NS:-}" ] || { export IN_NS=1; exec setsid -w unshare -Un --map-current-user --keep-caps "$0" "$@"; }
[ -n "${NET:-}" ] || ip link set lo up
here=$(cd "$(dirname "$0")" && pwd); name=$1; shift
d=$WORK/$name; mkdir -p "$d"; [ "${KEEP:-0}" = 1 ] || rm -rf "$d/root"
python3 "$here/server.py" "${FILES:-$d}" > "$d/server.log" 2>&1 & srv=$!
trap 'kill $srv 2>/dev/null' EXIT
sleep 0.5
"$PROBE/ext_probe" --h-root="$d/root" "$@" > "$d/probe.log" 2>&1 & pid=$!
sleep "${PSAT:-6}"
# Processes of this run: everything started from this probe directory.
for p in /proc/[0-9]*; do
  [ "$(cut -d' ' -f5 "$p/stat" 2>/dev/null)" = $$ ] || continue
  grep -qa ext_probe "$p/comm" 2>/dev/null || continue
t=$(tr '\0' ' ' < "$p/cmdline" | grep -oE -- '--(type|extension-process|utility-sub-type)(=[^ ]*)?' | sort -u | tr '\n' ' ')
  echo "PROC ${t:-browser} rss=$(awk '/^VmRSS/{print $2}' "$p/status")kB"
done | sort > "$d/procs.log"
wait $pid; echo "exit $?" >> "$d/probe.log"
echo "procs: $(wc -l < "$d/procs.log")"; cat "$d/procs.log"
grep REPORT "$d/server.log"; grep -vE "CEFREQ|CTXREQ" "$d/probe.log" | tail -40
