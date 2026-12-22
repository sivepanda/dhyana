cd /tmp/cef-ext; export PROBE=$PWD/build/Release WORK=/tmp/cef-ext/work PSAT=9
[ -d mv2build ] || { cp -r build/Release mv2build; python3 src/patch-mv2.py mv2build/libcef.so; }
S=/tmp/cef-ext/src; P=http://127.0.0.1:8787/page.html; ID=nnkkneofamhccgppjceafejdnmghabjk
for t in good bad; do rm -rf crx-$t; python3 src/pack-crx.py src/ext-mv3-blocking crx-$t $([ $t = bad ] && echo --tamper); done
r() { n=$1; shift; timeout 60 src/run.sh $n --h-secs=14 "$@" > work/$n.out 2>&1 & }
mkdir -p work
r base "--h-view=0:$P?v0"
r ctx --h-ext=$S/ext-mv3 "--h-view=0:$P?v0" "--h-view=1:$P?v1" "--h-view=p:$P?vp"
r popup --h-ext=$S/ext-mv3 "--h-view=0:$P?v0" "--h-view=0:chrome-extension://$ID/popup.html"
KEEP=1 r mv3 --h-ext=$S/ext-mv3 "--h-view=0:$P?v0"
r mv2-stock --h-ext=$S/ext-mv2 "--h-view=0:$P?v0"
PROBE=$PWD/mv2build r mv2-patched --h-ext=$S/ext-mv2 "--h-view=0:$P?v0"
FILES=$PWD/crx-good r policy --h-policy=$PWD/crx-good/policy "--h-view=0:$P?v0"
FILES=$PWD/crx-bad r policy-tampered --h-policy=$PWD/crx-bad/policy "--h-view=0:$P?v0"
wait
for n in base ctx popup mv3 mv2-stock mv2-patched policy policy-tampered; do echo "##### $n"; grep -vE 'dbus|Fontconfig|PROC |onUpdated|webRequest.observe' work/$n.out | cut -c1-560; done
