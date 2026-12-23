"""Adds a run of four store extensions to DhyanaCefHostTest.cpp. Used by run.sh."""
import sys
t=open(sys.argv[1]).read()
body=r'''
void StoreRun(const std::string& aHost, const std::string& aRoot, const char* aOzone) {
  struct Ext { const char* key; const char* id; };
  const Ext exts[] = {{"ubol","ddkjiahejlhfcafbddmgiahcphecmpfh"},{"dark","eimadpbcbfnmbkopoojfekhnkhdbieeh"},
                      {"bitw","nngceckbapebfimnlniiiahkandclblb"},{"react","fmkadmapgofadopljbjfkapdkoienihi"}};
  PageServer pages;
  pages.Start({{"/ads.html", "<title>wait</title><script>var r={};function d(n,v){r[n]=v;if(Object.keys(r).length==3)document.title='ads='+JSON.stringify(r)}</script>"
     "<script src='https://www.google-analytics.com/analytics.js' onload='d(\"ga\",\"loaded\")' onerror='d(\"ga\",\"blocked\")'></script>"
     "<script src='https://securepubads.g.doubleclick.net/tag/js/gpt.js' onload='d(\"gpt\",\"loaded\")' onerror='d(\"gpt\",\"blocked\")'></script>"
     "<script src='https://code.jquery.com/jquery-3.7.1.min.js' onload='d(\"jq\",\"loaded\")' onerror='d(\"jq\",\"blocked\")'></script>"},
   {"/dark.html", "<title>wait</title><body style='background:#fff;color:#000'><h1>Plain page</h1><p>text</p><script>setInterval(()=>{document.title='bg='+getComputedStyle(document.body).backgroundColor+' '+document.documentElement.getAttribute('data-darkreader-mode')},300)</script>"},
   {"/login.html", "<title>login</title><form><input type=text name=username autocomplete=username><input type=password name=password autocomplete=current-password><button>Log in</button></form>"},
   {"/react.html", "<title>wait</title><div id=root></div><script src='https://unpkg.com/react@18.3.1/umd/react.development.js'></script><script src='https://unpkg.com/react-dom@18.3.1/umd/react-dom.development.js'></script>"
     "<script>function Greeting(p){return React.createElement('h1',null,'Hello '+p.name)}ReactDOM.createRoot(root).render(React.createElement(Greeting,{name:'panel'}));setTimeout(()=>{let h=window.__REACT_DEVTOOLS_GLOBAL_HOOK__;document.title='hook='+!!h+' renderers='+(h&&h.renderers?h.renderers.size:0)},1500)</script>"}});
  std::map<std::string, std::string> approved;
  auto policy = [&] {
    std::string e;
    for (auto& x : exts) {
      if (!e.empty()) e += ",";
      e += std::string("\"") + x.id + "\":{\"enabled\":true" + (approved.count(x.id) ? ",\"approved\":" + approved[x.id] : "") + "}";
    }
    return "proxy.mode=direct\ndoh.mode=off\ncookies=1\nextensions={" + e + "}";
  };
  auto tab = [&](Client& c, uint32_t v, int i, bool a) {
    c.SendUICommand(v, "{\"type\":\"extensionTab\",\"windowId\":7,\"index\":" + std::to_string(i) + ",\"active\":" + (a ? "true" : "false") + "}");
  };
  auto start = [&](Client& c) {
    DhyanaHello hello{DHYANA_HOST_PROTOCOL_VERSION, uint32_t(getpid())};
    c.Spawn(aHost, aRoot, aOzone);
    c.Send(DHYANA_MSG_HELLO, 0, [&](DhyanaWriter& w) { dhyana_write_struct(&w, &hello); dhyana_write_cstr(&w, "store"); dhyana_write_u32(&w, DHYANA_GECKO_SENDS_POLICY | DHYANA_GECKO_UI); });
    c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, policy());
    c.WaitFor([&] { return c.mHello; }, 30, "hello");
    c.SendUICommand(0, "{\"type\":\"extensionWindow\",\"windowId\":7}");
  };
  auto stop = [&](Client& c) { c.Send(DHYANA_MSG_SHUTDOWN, 0); double t; int code = WaitExit(c.Pid(), 10, &t); Say("exit %d", code); if (code < 0) kill(c.Pid(), SIGKILL); c.CloseSocket(); };
  auto shot = [&](Client& c, uint32_t v, const char* n) { DumpFrame(c, v, n); Say("STORE %s title '%s' url %.120s", n, c.View(v).title.c_str(), c.View(v).url.c_str()); };
  auto page = [&](Client& c, uint32_t v, const char* p, double secs, const char* n) {
    c.CreateView(v, pages.Url(p), 700, 400, 1.0, 0, 0, false); tab(c, v, int(v), true); c.Drain(secs); shot(c, v, n); };
  auto popup = [&](Client& c, uint32_t tabView, uint32_t v, const char* id, const char* n) {
    size_t from = c.mUIEvents.size();
    c.SendUICommand(tabView, std::string("{\"type\":\"extensionClick\",\"id\":\"") + id + "\"}");
    std::string e = c.WaitUI(tabView, {"\"extensionClicked\"", id}, from);
    size_t a = e.find("\"popup\":\""); std::string url = a == std::string::npos ? "" : e.substr(a + 9, e.find('"', a + 9) - a - 9);
    Say("STORE click %s popup '%s'", n, url.c_str());
    if (url.empty()) return;
    c.CreateView(v, url, 420, 600, 1.0, 0, 0, false); c.Drain(6); shot(c, v, n);
  };
  {
    Client c; start(c);
    page(c, 1, "/ads.html", 5, "ads-before.png");
    for (auto& x : exts) {
      std::string e = c.WaitUI(0, {"\"extension\"", x.id}, 0, 120);
      size_t i = e.find("\"icon\":\""); std::string s = e; if (i != std::string::npos) { size_t j = e.find('"', i + 8); s = e.substr(0, i + 8) + std::to_string(j - i - 8) + " bytes" + e.substr(j); }
      Say("STORE event %s %s", x.key, s.c_str());
      size_t a = e.find("\"permissions\":["); if (a != std::string::npos) approved[x.id] = e.substr(a + 14, e.find(']', a) - a - 13);
    }
    c.SendPrivacy(DHYANA_MSG_PRIVACY_POLICY, 0, 0, policy());
    for (auto& x : exts) Say("STORE enabled %s %d", x.key, !c.WaitUI(0, {"\"extension\"", x.id, "\"enabled\":true", "\"needsApproval\":false"}).empty());
    c.Drain(10);
    for (auto& e : c.mUIEvents) if (Contains(e, "extensionCreateTab") || Contains(e, "extensionFailed")) Say("STORE %.300s", e.c_str());
    page(c, 2, "/ads.html", 5, "ads-after.png");
    stop(c);
  }
  {
    Client c; start(c); c.Drain(1);
    page(c, 1, "/ads.html", 6, "ads-restart.png");
    popup(c, 1, 51, exts[0].id, "ubol-popup.png");
    Say("STORE ubol action %.300s", c.UIEvent(1, {"\"extensionAction\"", exts[0].id}).c_str());
    page(c, 2, "/dark.html", 5, "dark-page.png");
    popup(c, 2, 52, exts[1].id, "dark-popup.png");
    page(c, 3, "/login.html", 4, "login.png");
    popup(c, 3, 53, exts[2].id, "bitw-popup.png");
    page(c, 4, "/react.html", 6, "react-page.png");
    popup(c, 4, 54, exts[3].id, "react-popup.png");
    DhyanaShowDevTools d{}; d.cssWidth = 1300; d.cssHeight = 600; d.devicePixelRatio = 1.0; d.inspectX = d.inspectY = DHYANA_DEVTOOLS_NO_POINT; d.devtoolsViewId = 60; d.frameRate = 30;
    c.SendStruct(DHYANA_MSG_SHOW_DEVTOOLS, 4, d);
    c.WaitFor([&] { return c.View(60).created; }, 20, "devtools"); c.Drain(8); shot(c, 60, "devtools.png");
    const char* cx = getenv("CLICK_X"); const char* cx2 = getenv("CLICK2");
    if (cx) { c.Click(60, atof(cx), 13); c.Drain(5); shot(c, 60, "devtools-click.png"); }
    if (cx2) { double x, y; sscanf(cx2, "%lf,%lf", &x, &y); c.Click(60, x, y); c.Drain(6); shot(c, 60, "devtools-click2.png"); }
    for (auto& e : c.mUIEvents) if (Contains(e, "extensionCreateTab") || Contains(e, "extensionFailed")) Say("STORE %.300s", e.c_str());
    stop(c);
  }
}
}  // namespace

int main('''
i=t.rindex('}  // namespace\n\nint main(')
t=t[:i]+body+t[i+len('}  // namespace\n\nint main('):]
t=t.replace('''  char rootTmpl[] = "/tmp/dhyana-cef-host-test-XXXXXX";''','''  { StoreRun(host, getenv("STORE_ROOT"), "headless"); return 0; }
  char rootTmpl[] = "/tmp/dhyana-cef-host-test-XXXXXX";''')
open(sys.argv[2],'w').write(t)
