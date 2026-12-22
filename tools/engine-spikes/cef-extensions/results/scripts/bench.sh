# Interleaved, one at a time, so runs do not disturb each other.
cd /tmp/cef-ext; export PROBE=$PWD/mv2build WORK=/tmp/cef-ext/work PSAT=5
S=/tmp/cef-ext/src; B=http://127.0.0.1:8787/bench.html
cut -d" " -f1 /proc/loadavg
for i in 1; do for c in none ext-static ext-mv2; do
  a=; [ $c = none ] || a=--h-ext=$S/$c
  timeout 40 src/run.sh bench-$c --h-secs=13 $a "--h-view=0:http://127.0.0.1:8787/blank.html" "--h-late=0:$B" > work/b.out 2>&1
  echo "$c $(grep -o 'ms per request.*' work/b.out | tail -1) $(grep -o "INIT.*" work/b.out) $(grep procs: work/b.out) rssMB=$(awk -F'rss=' '/PROC/{s+=$2} END{print int(s/1024)}' work/b.out)"
done; done; cut -d" " -f1 /proc/loadavg
