cd /tmp/cef-ext; make -s -j8 -C build ext_probe 2>&1 | grep -E "error" ; cp build/Release/ext_probe mv2build/
export PROBE=$PWD/build/Release WORK=/tmp/cef-ext/work PSAT=9
S=/tmp/cef-ext/src; P=http://127.0.0.1:8787/page.html
r() { n=$1; shift; timeout 60 src/run.sh $n --h-secs=${SECS:-15} "$@" > work/$n.out 2>&1 & }
PROBE=$PWD/mv2build r mv2-late --h-ext=$S/ext-mv2 "--h-view=0:http://127.0.0.1:8787/blank.html" "--h-late=0:$P?late"
r static1 --h-ext=$S/ext-static "--h-view=0:$P?v0" 
python3 - <<'X'
import json,glob
for f in glob.glob('/tmp/cef-ext/work/mv3/root/ctx-0/*Preferences'):
    d=json.load(open(f)); e=d.get('extensions',{}).get('settings',{}).get('nnkkneofamhccgppjceafejdnmghabjk'); print(f, bool(e))
    if e: e['incognito']=True; json.dump(d,open(f,'w'))
X
KEEP=1 r mv3 --h-ext=$S/ext-mv3 "--h-view=0:http://127.0.0.1:8787/blank.html" "--h-late=p:$P?vp"
NET=1 r store "--h-view=0:https://chromewebstore.google.com/detail/ublock-origin-lite/ddkjiahejlhfcafbddmgiahcphecmpfh" "--h-js=setTimeout(()=>console.log('STORE '+JSON.stringify({ua:navigator.userAgent,wsp:typeof chrome!='undefined'&&typeof chrome.webstorePrivate, fns:Object.keys((window.chrome||{}).webstorePrivate||{}).slice(0,12), btn:[...document.querySelectorAll('button')].map(b=>b.innerText.trim()+(b.disabled?' (disabled)':'')).filter(t=>t).slice(0,14)})),5000)"
wait
for n in mv2-late static1 mv3 store; do echo "##### $n"; grep -vE 'dbus|Fontconfig|onUpdated|webRequest.observe|"(tabs|action|windows|scripting|dnr|contextMenus|userScripts)' work/$n.out | cut -c1-900; done
echo "== CEFREQ sees ws/worker?"; grep -hE "CEFREQ.*(ws|-w\.json)" work/base/probe.log work/ctx/probe.log | sort | uniq -c | head
echo "== mv2-late timeline"; grep -n "SERVED\|REPORT" work/mv2-late/server.log | head -30 | cut -c1-200
