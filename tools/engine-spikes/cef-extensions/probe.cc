// Opens off-screen (Alloy style) browsers the way dhanya-cef-host does, and
// logs what they do. Usage:
//   ext_probe --h-root=DIR --h-secs=N [--h-ext=DIR,DIR] [--h-sw=name[=value]]...
//             [--h-policy=DIR]  Chrome policy directory (managed/*.json)
//             --h-view=<ctx>:<url>...      ctx: 0 global, 1 second disk, p private
//             [--h-late=<ctx>:<url>] opened after 5 s   [--h-js=code] run after load
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#include <chrono>
#include <map>
#include <string>
#include <vector>

#include "include/cef_app.h"
#include "include/cef_client.h"
#include "include/cef_request_context.h"
#include "include/cef_task.h"
#include "include/wrapper/cef_helpers.h"

namespace {
std::string gRoot, gExt, gPolicy;
std::vector<std::string> gSwitches, gViews, gLate;
std::string gJs;
int gSecs = 10;
auto gT0 = std::chrono::steady_clock::now();
double Now() {
  return std::chrono::duration<double, std::milli>(
             std::chrono::steady_clock::now() - gT0).count();
}
#define SAY(fmt, ...) fprintf(stderr, "[%7.0f] " fmt "\n", Now(), ##__VA_ARGS__)

class Client : public CefClient, public CefRenderHandler, public CefLoadHandler,
               public CefDisplayHandler, public CefRequestHandler,
               public CefResourceRequestHandler, public CefLifeSpanHandler {
 public:
  explicit Client(std::string aName) : mName(std::move(aName)) {}
  CefRefPtr<CefRenderHandler> GetRenderHandler() override { return this; }
  CefRefPtr<CefLoadHandler> GetLoadHandler() override { return this; }
  CefRefPtr<CefDisplayHandler> GetDisplayHandler() override { return this; }
  CefRefPtr<CefRequestHandler> GetRequestHandler() override { return this; }
  CefRefPtr<CefLifeSpanHandler> GetLifeSpanHandler() override { return this; }
  void GetViewRect(CefRefPtr<CefBrowser>, CefRect& r) override { r = CefRect(0, 0, 800, 600); }
  void OnPaint(CefRefPtr<CefBrowser>, PaintElementType, const RectList&, const void* buf,
               int w, int h) override {
    // Count distinct pixels so a blank frame is not taken for content.
    const uint32_t* p = static_cast<const uint32_t*>(buf);
    bool varied = false;
    for (int i = 1; i < w * h && !varied; ++i) varied = p[i] != p[0];
    if (!mPaints++ || (varied && !mVaried)) {
      SAY("VIEW %s paint #%d %dx%d %s", mName.c_str(), mPaints, w, h, varied ? "content" : "blank");
    }
    mVaried |= varied;
  }
  void OnAfterCreated(CefRefPtr<CefBrowser> b) override {
    SAY("VIEW %s created id=%d style=%d windowless=%d", mName.c_str(), b->GetIdentifier(),
        b->GetHost()->GetRuntimeStyle(), b->GetHost()->IsWindowRenderingDisabled());
  }
  void OnLoadEnd(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> f, int status) override {
    if (f->IsMain() && !gJs.empty()) f->ExecuteJavaScript(gJs, "", 0);
    if (f->IsMain()) SAY("VIEW %s loaded %s status=%d", mName.c_str(), f->GetURL().ToString().c_str(), status);
  }
  void OnLoadError(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>, ErrorCode e, const CefString& t,
                   const CefString& u) override {
    SAY("VIEW %s error %d %s %s", mName.c_str(), e, t.ToString().c_str(), u.ToString().c_str());
  }
  bool OnConsoleMessage(CefRefPtr<CefBrowser>, cef_log_severity_t, const CefString& m,
                        const CefString&, int) override {
    SAY("VIEW %s console %s", mName.c_str(), m.ToString().substr(0, 300).c_str());
    return true;
  }
  CefRefPtr<CefResourceRequestHandler> GetResourceRequestHandler(
      CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>, CefRefPtr<CefRequest>, bool, bool,
      const CefString&, bool&) override { return this; }
  ReturnValue OnBeforeResourceLoad(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>,
                                   CefRefPtr<CefRequest> r, CefRefPtr<CefCallback>) override {
    SAY("CEFREQ %s type=%d %s", mName.c_str(), r->GetResourceType(), r->GetURL().ToString().c_str());
    return RV_CONTINUE;
  }

 private:
  std::string mName;
  int mPaints = 0;
  bool mVaried = false;
  IMPLEMENT_REFCOUNTING(Client);
};

// Sees requests that belong to no view, such as a service worker's.
class CtxHandler : public CefRequestContextHandler, public CefResourceRequestHandler {
 public:
  CefRefPtr<CefResourceRequestHandler> GetResourceRequestHandler(
      CefRefPtr<CefBrowser> b, CefRefPtr<CefFrame>, CefRefPtr<CefRequest> r, bool, bool,
      const CefString& initiator, bool&) override {
    if (!b) SAY("CTXREQ type=%d init=%s %s", r->GetResourceType(), initiator.ToString().c_str(), r->GetURL().ToString().c_str());
    return nullptr;
  }
  IMPLEMENT_REFCOUNTING(CtxHandler);
};

class App : public CefApp, public CefBrowserProcessHandler {
 public:
  CefRefPtr<CefBrowserProcessHandler> GetBrowserProcessHandler() override { return this; }
  void OnBeforeCommandLineProcessing(const CefString& type, CefRefPtr<CefCommandLine> c) override {
    if (!type.empty()) return;
    c->AppendSwitchWithValue("ozone-platform", "headless");
    c->AppendSwitchWithValue("use-angle", "swiftshader");
    if (!gExt.empty()) c->AppendSwitchWithValue("load-extension", gExt);
    for (auto& s : gSwitches) {
      size_t eq = s.find('=');
      if (eq == std::string::npos) c->AppendSwitch(s);
      else c->AppendSwitchWithValue(s.substr(0, eq), s.substr(eq + 1));
    }
  }
  IMPLEMENT_REFCOUNTING(App);
};

class Fn : public CefTask {
 public:
  explicit Fn(void (*f)()) : mF(f) {}
  void Execute() override { mF(); }
  void (*mF)();
  IMPLEMENT_REFCOUNTING(Fn);
};

void OpenViews(const std::vector<std::string>& aViews) {
  static std::map<char, CefRefPtr<CefRequestContext>> ctx;
  for (auto& v : aViews) {
    char k = v[0];
    if (!ctx[k]) {
      if (k == '0') {
        ctx[k] = CefRequestContext::CreateContext(CefRequestContext::GetGlobalContext(), new CtxHandler);
      } else {
        CefRequestContextSettings s;
        if (k == '1') CefString(&s.cache_path) = gRoot + "/ctx-1";
        ctx[k] = CefRequestContext::CreateContext(s, new CtxHandler);
      }
    }
    CefWindowInfo wi;
    wi.SetAsWindowless(kNullWindowHandle);
    CefBrowserSettings bs;
    bs.windowless_frame_rate = 30;
    CefBrowserHost::CreateBrowser(wi, new Client(v), v.substr(2), bs, nullptr, ctx[k]);
  }
}
}  // namespace

int main(int argc, char** argv) {
  CefMainArgs sub(argc, argv);
  CefRefPtr<App> app = new App();
  for (int i = 1; i < argc; ++i) {
    if (!strncmp(argv[i], "--type=", 7)) _exit(CefExecuteProcess(sub, app, nullptr));
  }
  auto val = [](const char* a, const char* k) { return strncmp(a, k, strlen(k)) ? nullptr : a + strlen(k); };
  for (int i = 1; i < argc; ++i) {
    if (auto v = val(argv[i], "--h-root=")) gRoot = v;
    else if (auto v = val(argv[i], "--h-ext=")) gExt = v;
    else if (auto v = val(argv[i], "--h-sw=")) gSwitches.push_back(v);
    else if (auto v = val(argv[i], "--h-view=")) gViews.push_back(v);
    else if (auto v = val(argv[i], "--h-policy=")) gPolicy = v;
    else if (auto v = val(argv[i], "--h-late=")) gLate.push_back(v);
    else if (auto v = val(argv[i], "--h-js=")) gJs = v;
    else if (auto v = val(argv[i], "--h-secs=")) gSecs = atoi(v);
  }
  static char a0[] = "ext_probe";
  static char* av[] = {a0, nullptr};
  CefMainArgs args(1, av);
  CefSettings s;
  s.windowless_rendering_enabled = true;
  s.command_line_args_disabled = true;
  s.log_severity = LOGSEVERITY_WARNING;
  CefString(&s.root_cache_path) = gRoot;
  CefString(&s.cache_path) = gRoot + "/ctx-0";
  if (!gPolicy.empty()) CefString(&s.chrome_policy_id) = gPolicy;
  double t = Now();
  if (!CefInitialize(args, s, app, nullptr)) return 4;
  SAY("INIT %.0f ms", Now() - t);
  CefPostTask(TID_UI, new Fn([] { OpenViews(gViews); }));
  CefPostDelayedTask(TID_UI, new Fn([] { OpenViews(gLate); }), 5000);
  CefPostDelayedTask(TID_UI, new Fn([] { SAY("END"); CefQuitMessageLoop(); }), gSecs * 1000);
  CefRunMessageLoop();
  fflush(stderr);
  // Views are still open: leave storage a moment to flush, then exit hard.
  _exit(0);
}
