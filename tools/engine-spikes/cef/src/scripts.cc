// Scripted scenarios. Each one starts after the first main-frame load and
// runs a list of timed steps on the GLib main loop, then quits.
//
// Input is injected with the CefBrowserHost::Send*Event / Ime* APIs, exactly
// what a Gecko-side adapter would call. Clicks are real (synthetic) mouse
// events, so they carry user activation, unlike ExecuteJavaScript.
#include <gtk/gtk.h>

#include <algorithm>
#include <deque>
#include <vector>

#include "spike.h"

namespace scripts {
namespace {

struct Step {
  int delay_ms;
  std::function<void()> fn;
};
std::deque<Step> g_steps;
bool g_started = false;
int g_loads = 0;

// Round-trip latency: native event sent -> page console.log("EV <type>").
int64_t g_rt_sent_us = 0;
std::string g_rt_expect;
std::vector<double> g_rt_ms;

CefRefPtr<CefBrowserHost> Host() {
  auto b = GetBrowser();
  return b ? b->GetHost() : nullptr;
}

void Eval(const std::string& js) {
  if (auto b = GetBrowser())
    b->GetMainFrame()->ExecuteJavaScript(js, "spike://eval", 1);
}

void MouseMove(int x, int y) {
  CefMouseEvent e;
  e.x = x;
  e.y = y;
  Host()->SendMouseMoveEvent(e, false);
}

void Click(int x, int y, bool measure = false) {
  CefMouseEvent e;
  e.x = x;
  e.y = y;
  Host()->SendMouseMoveEvent(e, false);
  if (measure) {
    g_rt_sent_us = NowUs();
    g_rt_expect = "EV mousedown";
  }
  Host()->SendMouseClickEvent(e, MBT_LEFT, false, 1);
  e.modifiers = 0;
  Host()->SendMouseClickEvent(e, MBT_LEFT, true, 1);
}

int HardwareKeycode(guint keyval) {
  GdkKeymapKey* keys = nullptr;
  gint n = 0;
  int code = 0;
  if (gdk_keymap_get_entries_for_keyval(
          gdk_keymap_get_for_display(gdk_display_get_default()), keyval, &keys,
          &n) &&
      n > 0)
    code = int(keys[0].keycode);
  g_free(keys);
  return code;
}

void TypeChar(char16_t c) {
  CefKeyEvent k;
  guint kv = gdk_unicode_to_keyval(c);
  int vk = (c >= 'a' && c <= 'z') ? c - 32 : c;
  bool shift = c >= 'A' && c <= 'Z';
  k.modifiers = shift ? EVENTFLAG_SHIFT_DOWN : 0;
  k.windows_key_code = vk;
  k.native_key_code = HardwareKeycode(kv);
  k.type = KEYEVENT_RAWKEYDOWN;
  Host()->SendKeyEvent(k);
  k.type = KEYEVENT_CHAR;
  k.character = c;
  k.unmodified_character = c;
  Host()->SendKeyEvent(k);
  k.type = KEYEVENT_KEYUP;
  k.character = 0;
  Host()->SendKeyEvent(k);
}

void SpecialKey(int vk, guint keyval) {
  CefKeyEvent k;
  k.windows_key_code = vk;
  k.native_key_code = HardwareKeycode(keyval);
  k.type = KEYEVENT_RAWKEYDOWN;
  Host()->SendKeyEvent(k);
  if (vk == 0x0D) {
    k.type = KEYEVENT_CHAR;
    k.character = '\r';
    Host()->SendKeyEvent(k);
  }
  k.type = KEYEVENT_KEYUP;
  k.character = 0;
  Host()->SendKeyEvent(k);
}

void Wheel(int x, int y, int dx, int dy) {
  CefMouseEvent e;
  e.x = x;
  e.y = y;
  Host()->SendMouseMoveEvent(e, false);
  Host()->SendMouseWheelEvent(e, dx, dy);
}

void Composition(const std::u16string& text) {
  CefCompositionUnderline ul;
  ul.range = CefRange(0, uint32_t(text.size()));
  ul.color = 0xFF000000;
  ul.background_color = 0;
  ul.thick = 0;
  Host()->ImeSetComposition(CefString(text), {ul}, CefRange::InvalidRange(),
                            CefRange(uint32_t(text.size()), uint32_t(text.size())));
}

std::string g_dump_name;
void RequestDump(const std::string& name) {
  g_dump_name = name;
  if (auto h = Host()) h->Invalidate(PET_VIEW);
}

void Add(int delay_ms, std::function<void()> fn) {
  g_steps.push_back({delay_ms, std::move(fn)});
}

gboolean RunNext(gpointer) {
  if (g_steps.empty()) return G_SOURCE_REMOVE;
  Step s = std::move(g_steps.front());
  g_steps.pop_front();
  if (GetBrowser()) s.fn();
  if (!g_steps.empty())
    g_timeout_add(guint(g_steps.front().delay_ms), RunNext, nullptr);
  return G_SOURCE_REMOVE;
}

void Quit() {
  Add(0, [] {
    if (!g_rt_ms.empty()) {
      std::vector<double> v = g_rt_ms;
      std::sort(v.begin(), v.end());
      double sum = 0;
      for (double x : v) sum += x;
      Log("input round trip (SendMouseClickEvent -> page mousedown -> "
          "OnConsoleMessage): n=%zu mean=%.2f p50=%.2f p95=%.2f max=%.2f ms",
          v.size(), sum / v.size(), v[v.size() / 2],
          v[std::min(v.size() - 1, size_t(v.size() * 0.95))], v.back());
    }
    GList* tl = gtk_window_list_toplevels();
    Log("GTK toplevel windows in browser process at end: %u", g_list_length(tl));
    g_list_free(tl);
    RequestQuit();
  });
}

const char* kUaJs =
    "(async()=>{const d=navigator.userAgentData;let h=null;"
    "try{h=d?await d.getHighEntropyValues(['architecture','bitness','model',"
    "'platformVersion','fullVersionList','uaFullVersion','wow64',"
    "'formFactors']):null}catch(e){h=String(e)}"
    "console.log('UAINFO '+JSON.stringify({userAgent:navigator.userAgent,"
    "brands:d&&d.brands,mobile:d&&d.mobile,platform:d&&d.platform,high:h,"
    "webdriver:navigator.webdriver,vendor:navigator.vendor,"
    "plugins:navigator.plugins.length,pdfViewerEnabled:navigator.pdfViewerEnabled,"
    "chromeObj:typeof window.chrome,chromeKeys:window.chrome?Object.keys(window.chrome):null}))})()";

void BuildPaint() {
  Add(3000, [] { RequestDump("after-load.png"); });
  Add(2000, [] {});
  Quit();
}

void BuildPump() {
  Add(1500, [] {});
  for (int i = 0; i < 60; ++i) Add(150, [] { Click(200, 200, true); });
  Add(3000, [] {});
  Quit();
}

void BuildInput() {
  // See pages/input.html for element positions.
  Add(800, [] { Click(150, 60); });                 // focus #text
  Add(300, [] { for (char16_t c : std::u16string(u"Hi Dhanya")) TypeChar(c); });
  Add(300, [] { SpecialKey(0x08, GDK_KEY_BackSpace); });
  Add(300, [] { SpecialKey(0x25, GDK_KEY_Left); });
  Add(300, [] { Eval("report('after-keys')"); });
  Add(300, [] { Click(150, 140); });                // focus #ime
  Add(300, [] { Composition(u"に"); });
  Add(200, [] { Composition(u"にほ"); });
  Add(200, [] { Composition(u"にほん"); });
  Add(300, [] { RequestDump("ime-composing.png"); });
  Add(300, [] { Host()->ImeCommitText(u"日本", CefRange::InvalidRange(), 0); });
  Add(300, [] { Composition(u"ご"); });
  Add(200, [] { Host()->ImeFinishComposingText(false); });
  Add(200, [] { Composition(u"xx"); });
  Add(200, [] { Host()->ImeCancelComposition(); });
  Add(300, [] { Eval("report('after-ime')"); });
  Add(300, [] { Wheel(300, 350, 0, -360); });       // scroll #scroller down
  Add(500, [] { Eval("report('after-wheel')"); });
  Add(300, [] { MouseMove(600, 300); });
  Add(200, [] { MouseMove(620, 320); });
  Add(300, [] { Click(150, 560); });                // <select> opens a popup widget
  Add(800, [] { RequestDump("select-popup.png"); });
  Add(800, [] { SpecialKey(0x1B, GDK_KEY_Escape); });
  Add(500, [] { Eval("report('final')"); });
  Add(500, [] { RequestDump("input-final.png"); });
  Add(800, [] {});
  Quit();
}

void BuildDevices() {
  // pages/devices.html: four buttons in a column at y = 40, 100, 160, 220.
  Add(1000, [] { Eval("probe()"); });
  const int ys[] = {40, 100, 160, 220};
  for (int y : ys) {
    Add(1500, [y] { Click(120, y); });
    Add(1500, [] { RequestDump(""); });
  }
  Add(4000, [] { Eval("summary()"); });
  Add(500, [] { RequestDump("devices.png"); });
  Add(1000, [] {});
  Quit();
}

void BuildUa() {
  Add(500, [] { Eval(kUaJs); });
  Add(1500, [] {});
  Quit();
}

void BuildGoogle() {
  Add(500, [] { Eval(kUaJs); });
  Add(6000, [] {
    Eval("console.log('PAGETEXT '+JSON.stringify({url:location.href,title:"
         "document.title,text:document.body.innerText.slice(0,1500)}))");
    RequestDump("google-accounts.png");
  });
  Add(2000, [] {});
  Quit();
}

void BuildGpu() {
  // chrome://gpu renders into an <info-view> shadow root.
  Add(3000, [] {
    Eval("(()=>{const v=document.querySelector('info-view');"
         "const t=(v&&v.shadowRoot?v.shadowRoot.textContent:document.body.innerText)"
         ".replace(/\\s*\\n\\s*/g,'\\n');"
         "for(const l of t.split('\\n'))if(l.trim())console.log('GPU '+l.trim())})()");
  });
  Add(1500, [] {});
  Quit();
}

}  // namespace

std::string TakeDumpName() {
  std::string n = g_dump_name;
  g_dump_name.clear();
  return n;
}

void OnMainFrameLoaded(const std::string& url, int status) {
  ++g_loads;
  if (g_started) return;
  if (url.empty() || url == "about:blank") return;
  g_started = true;
  const std::string& s = g_opts.script;
  if (s.empty()) return;
  Log("script '%s' starting", s.c_str());
  if (s == "paint") BuildPaint();
  else if (s == "pump") BuildPump();
  else if (s == "input") BuildInput();
  else if (s == "devices") BuildDevices();
  else if (s == "ua") BuildUa();
  else if (s == "google") BuildGoogle();
  else if (s == "gpu") BuildGpu();
  else {
    Log("unknown script '%s'", s.c_str());
    return;
  }
  g_timeout_add(guint(g_steps.front().delay_ms), RunNext, nullptr);
}

void OnConsole(const std::string& m) {
  if (g_rt_sent_us && m.rfind(g_rt_expect, 0) == 0) {
    g_rt_ms.push_back((NowUs() - g_rt_sent_us) / 1000.0);
    g_rt_sent_us = 0;
  }
}

void OnPaintFrame(bool) {}

}  // namespace scripts
