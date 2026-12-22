cd /tmp/cef-ext; make -s -j8 -C build ext_probe 2>&1 | grep -E "error" ; cp build/Release/ext_probe mv2build/
export PROBE=$PWD/build/Release WORK=/tmp/cef-ext/work PSAT=8
S=/tmp/cef-ext/src; P=http://127.0.0.1:8787/page.html
r() { n=$1; shift; timeout 60 src/run.sh $n --h-secs=${SECS:-14} "$@" > work/$n.out 2>&1 & }
r ctxreq "--h-view=0:$P?v0"
rm -rf work/incog; cp -r work/mv3 work/incog; rm -f work/incog/root/Singleton*
python3 - <<'X'
import json,glob
for f in glob.glob('/tmp/cef-ext/work/incog/root/Default/*Preferences'):
    d=json.load(open(f)); e=d.get('extensions',{}).get('settings',{}).get('nnkkneofamhccgppjceafejdnmghabjk'); print(f, bool(e))
    if e: e['incognito']=True; json.dump(d,open(f,'w'))
X
KEEP=1 r incog --h-ext=$S/ext-mv3 "--h-view=0:http://127.0.0.1:8787/blank.html" "--h-late=p:$P?vp"
# Start-up race, 4 cold starts each: does the first request get blocked?
wait
for i in 1 2 3; do SECS=5 PSAT=1 r race-s$i --h-ext=$S/ext-static "--h-view=0:$P?v0"; SECS=5 PSAT=1 r race-d$i --h-ext=$S/ext-mv3 "--h-view=0:$P?v0"; wait; done
grep -h "CTXREQ" work/ctxreq/probe.log | head; echo "ws seen by either handler: $(grep -cE '(CEFREQ|CTXREQ).* ws:' work/ctxreq/probe.log)"
for i in 1 2 3; do for t in s d; do echo "race $t$i $(grep -o '"earlyLoaded":{[^}]*}' work/race-$t$i.out)"; done; done
grep -E "page:vp|insertCSS" work/incog.out | cut -c1-500
