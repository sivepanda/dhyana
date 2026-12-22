// CEF off-screen rendering spike: GTK3 window + GLib main loop (like Gecko on
// Linux), CEF windowless browser, external message pump, dmabuf import,
// input forwarding (including GtkIMContext -> CEF IME calls).
#include <gtk/gtk.h>
#include <sys/stat.h>
#include <unistd.h>

#include <cstring>
#include <vector>

#include "app.h"
#include "client.h"
#include "include/cef_version.h"
#include "spike.h"

namespace {

CefRefPtr<SpikeClient> g_client;
GtkWidget* g_area = nullptr;
GtkIMContext* g_im = nullptr;
bool g_composing = false;
const GdkEventKey* g_pending_key = nullptr;  // key being filtered by the IM
bool g_pending_handled = false;

bool StartsWith(const char* s, const char* p, const char** rest) {
  size_t n = strlen(p);
  if (strncmp(s, p, n) != 0) return false;
  *rest = s + n;
  return true;
}

void ParseOptions(int argc, char** argv) {
  for (int i = 1; i < argc; ++i) {
    const char* a = argv[i];
    const char* v;
    if (StartsWith(a, "--spike-url=", &v)) g_opts.url = v;
    else if (StartsWith(a, "--spike-script=", &v)) g_opts.script = v;
    else if (StartsWith(a, "--spike-out=", &v)) g_opts.out_dir = v;
    else if (StartsWith(a, "--spike-ua=", &v)) g_opts.user_agent = v;
    else if (StartsWith(a, "--spike-duration=", &v)) g_opts.duration_s = atoi(v);
    else if (StartsWith(a, "--spike-busy-ms=", &v)) g_opts.busy_ms = atoi(v);
    else if (StartsWith(a, "--spike-fps=", &v)) g_opts.frame_rate = atoi(v);
    else if (StartsWith(a, "--spike-dump-frames=", &v)) g_opts.dump_frames = atoi(v);
    else if (StartsWith(a, "--spike-size=", &v)) sscanf(v, "%dx%d", &g_opts.width, &g_opts.height);
    else if (!strcmp(a, "--spike-no-shared-texture")) g_opts.shared_texture = false;
    else if (!strcmp(a, "--spike-no-sandbox")) g_opts.no_sandbox = true;
    else if (!strcmp(a, "--spike-log-info")) g_opts.log_info = true;
  }
}

uint32_t Modifiers(guint state) {
  uint32_t m = 0;
  if (state & GDK_SHIFT_MASK) m |= EVENTFLAG_SHIFT_DOWN;
  if (state & GDK_CONTROL_MASK) m |= EVENTFLAG_CONTROL_DOWN;
  if (state & GDK_MOD1_MASK) m |= EVENTFLAG_ALT_DOWN;
  if (state & GDK_LOCK_MASK) m |= EVENTFLAG_CAPS_LOCK_ON;
  if (state & GDK_BUTTON1_MASK) m |= EVENTFLAG_LEFT_MOUSE_BUTTON;
  if (state & GDK_BUTTON2_MASK) m |= EVENTFLAG_MIDDLE_MOUSE_BUTTON;
  if (state & GDK_BUTTON3_MASK) m |= EVENTFLAG_RIGHT_MOUSE_BUTTON;
  return m;
}

// Minimal GDK keyval -> Windows virtual key code map (enough for the spike;
// the real backend should port cefclient's KeyboardCodeFromXKeysym).
int VKey(guint kv) {
  guint u = gdk_keyval_to_upper(kv);
  if (u >= 'A' && u <= 'Z') return int(u);
  if (kv >= '0' && kv <= '9') return int(kv);
  switch (kv) {
    case GDK_KEY_Return: case GDK_KEY_KP_Enter: return 0x0D;
    case GDK_KEY_BackSpace: return 0x08;
    case GDK_KEY_Tab: case GDK_KEY_ISO_Left_Tab: return 0x09;
    case GDK_KEY_Escape: return 0x1B;
    case GDK_KEY_space: return 0x20;
    case GDK_KEY_Page_Up: return 0x21;
    case GDK_KEY_Page_Down: return 0x22;
    case GDK_KEY_End: return 0x23;
    case GDK_KEY_Home: return 0x24;
    case GDK_KEY_Left: return 0x25;
    case GDK_KEY_Up: return 0x26;
    case GDK_KEY_Right: return 0x27;
    case GDK_KEY_Down: return 0x28;
    case GDK_KEY_Delete: return 0x2E;
    case GDK_KEY_Shift_L: case GDK_KEY_Shift_R: return 0x10;
    case GDK_KEY_Control_L: case GDK_KEY_Control_R: return 0x11;
    case GDK_KEY_Alt_L: case GDK_KEY_Alt_R: return 0x12;
    case GDK_KEY_period: return 0xBE;
    case GDK_KEY_comma: return 0xBC;
    case GDK_KEY_minus: return 0xBD;
    case GDK_KEY_slash: return 0xBF;
  }
  if (kv >= GDK_KEY_F1 && kv <= GDK_KEY_F12) return 0x70 + int(kv - GDK_KEY_F1);
  return 0;
}

void SendKey(const GdkEventKey* ev, cef_key_event_type_t type, int vk,
             char16_t ch) {
  CefRefPtr<CefBrowser> b = GetBrowser();
  if (!b) return;
  CefKeyEvent k;
  k.type = type;
  k.modifiers = Modifiers(ev->state);
  k.windows_key_code = vk;
  k.native_key_code = ev->hardware_keycode;
  k.character = ch;
  k.unmodified_character = ch;
  b->GetHost()->SendKeyEvent(k);
}

CefMouseEvent MouseAt(double x, double y, guint state) {
  CefMouseEvent e;
  e.x = int(x);
  e.y = int(y);
  e.modifiers = Modifiers(state);
  return e;
}

gboolean OnMotion(GtkWidget*, GdkEventMotion* ev, gpointer) {
  if (auto b = GetBrowser())
    b->GetHost()->SendMouseMoveEvent(MouseAt(ev->x, ev->y, ev->state), false);
  return TRUE;
}

gboolean OnLeave(GtkWidget*, GdkEventCrossing* ev, gpointer) {
  if (auto b = GetBrowser())
    b->GetHost()->SendMouseMoveEvent(MouseAt(ev->x, ev->y, ev->state), true);
  return TRUE;
}

gboolean OnButton(GtkWidget* w, GdkEventButton* ev, gpointer) {
  gtk_widget_grab_focus(w);
  auto b = GetBrowser();
  if (!b) return TRUE;
  CefBrowserHost::MouseButtonType bt =
      ev->button == 3 ? MBT_RIGHT : ev->button == 2 ? MBT_MIDDLE : MBT_LEFT;
  int count = ev->type == GDK_2BUTTON_PRESS ? 2 : ev->type == GDK_3BUTTON_PRESS ? 3 : 1;
  if (ev->type == GDK_2BUTTON_PRESS || ev->type == GDK_3BUTTON_PRESS) return TRUE;
  b->GetHost()->SendMouseClickEvent(MouseAt(ev->x, ev->y, ev->state), bt,
                                    ev->type == GDK_BUTTON_RELEASE, count);
  return TRUE;
}

gboolean OnScroll(GtkWidget*, GdkEventScroll* ev, gpointer) {
  auto b = GetBrowser();
  if (!b) return TRUE;
  double dx = 0, dy = 0;
  switch (ev->direction) {
    case GDK_SCROLL_UP: dy = -1; break;
    case GDK_SCROLL_DOWN: dy = 1; break;
    case GDK_SCROLL_LEFT: dx = -1; break;
    case GDK_SCROLL_RIGHT: dx = 1; break;
    case GDK_SCROLL_SMOOTH: gdk_event_get_scroll_deltas((GdkEvent*)ev, &dx, &dy); break;
  }
  b->GetHost()->SendMouseWheelEvent(MouseAt(ev->x, ev->y, ev->state),
                                    int(-dx * 120), int(-dy * 120));
  return TRUE;
}

gboolean OnKeyPress(GtkWidget*, GdkEventKey* ev, gpointer) {
  g_pending_key = ev;
  g_pending_handled = false;
  gboolean filtered = gtk_im_context_filter_keypress(g_im, ev);
  g_pending_key = nullptr;
  if (g_pending_handled) return TRUE;  // commit callback already sent it
  if (filtered) {
    SendKey(ev, KEYEVENT_RAWKEYDOWN, 0xE5 /* VKEY_PROCESSKEY */, 0);
    return TRUE;
  }
  int vk = VKey(ev->keyval);
  SendKey(ev, KEYEVENT_RAWKEYDOWN, vk, 0);
  gunichar uc = gdk_keyval_to_unicode(ev->keyval);
  if (ev->keyval == GDK_KEY_Return) uc = '\r';
  if (uc && !(ev->state & GDK_CONTROL_MASK))
    SendKey(ev, KEYEVENT_CHAR, vk, char16_t(uc));
  return TRUE;
}

gboolean OnKeyRelease(GtkWidget*, GdkEventKey* ev, gpointer) {
  if (gtk_im_context_filter_keypress(g_im, ev)) return TRUE;
  SendKey(ev, KEYEVENT_KEYUP, VKey(ev->keyval), 0);
  return TRUE;
}

void OnImCommit(GtkIMContext*, const gchar* text, gpointer) {
  auto b = GetBrowser();
  if (!b) return;
  std::u16string u = CefString(text).ToString16();
  if (g_pending_key && !g_composing && u.size() == 1) {
    // Plain typing through the simple IM: deliver as a normal key press.
    int vk = VKey(g_pending_key->keyval);
    SendKey(g_pending_key, KEYEVENT_RAWKEYDOWN, vk, 0);
    SendKey(g_pending_key, KEYEVENT_CHAR, vk, u[0]);
    g_pending_handled = true;
    return;
  }
  Log("IM commit '%s' -> ImeCommitText", text);
  b->GetHost()->ImeCommitText(text, CefRange::InvalidRange(), 0);
  g_composing = false;
  if (g_pending_key) g_pending_handled = true;
}

void OnImPreedit(GtkIMContext* im, gpointer) {
  auto b = GetBrowser();
  if (!b) return;
  gchar* str = nullptr;
  gint cursor = 0;
  gtk_im_context_get_preedit_string(im, &str, nullptr, &cursor);
  std::u16string u = CefString(str).ToString16();
  Log("IM preedit '%s' cursor=%d -> ImeSetComposition", str, cursor);
  if (u.empty()) {
    if (g_composing) b->GetHost()->ImeCancelComposition();
    g_composing = false;
  } else {
    CefCompositionUnderline ul;
    ul.range = CefRange(0, uint32_t(u.size()));
    ul.color = 0xFF000000;
    ul.background_color = 0;
    ul.thick = 0;
    b->GetHost()->ImeSetComposition(str, {ul}, CefRange::InvalidRange(),
                                    CefRange(cursor, cursor));
    g_composing = true;
  }
  g_free(str);
}

gboolean OnFocus(GtkWidget*, GdkEventFocus* ev, gpointer) {
  if (ev->in) gtk_im_context_focus_in(g_im);
  else gtk_im_context_focus_out(g_im);
  if (auto b = GetBrowser()) b->GetHost()->SetFocus(ev->in);
  return FALSE;
}

void OnRealize(GtkGLArea* area, gpointer) { frames::OnGLAreaRealized(area); }

gboolean OnRender(GtkGLArea* area, GdkGLContext*, gpointer) {
  int s = gtk_widget_get_scale_factor(GTK_WIDGET(area));
  return frames::OnGLAreaRender(gtk_widget_get_allocated_width(GTK_WIDGET(area)) * s,
                                gtk_widget_get_allocated_height(GTK_WIDGET(area)) * s);
}

gboolean OnDraw(GtkWidget*, cairo_t* cr, gpointer) {
  return frames::DrawCairo(cr);
}

void OnSizeAllocate(GtkWidget* w, GdkRectangle* r, gpointer) {
  int s = gtk_widget_get_scale_factor(w);
  g_client->SetViewSize(r->width, r->height, float(s));
  if (auto b = GetBrowser()) {
    b->GetHost()->NotifyScreenInfoChanged();
    b->GetHost()->WasResized();
  }
}

gboolean OnDeadline(gpointer) {
  Log("duration elapsed, quitting");
  RequestQuit();
  return G_SOURCE_REMOVE;
}

void OnWindowDestroy(GtkWidget*, gpointer) {
  g_area = nullptr;
  RequestQuit();
}

}  // namespace

void RequestQuit() {
  static bool requested = false;
  if (requested) return;
  requested = true;
  if (auto b = GetBrowser()) b->GetHost()->CloseBrowser(true);
  else gtk_main_quit();
}

int main(int argc, char** argv) {
  // Subprocesses (renderer, GPU, utility, zygote) exit here.
  CefMainArgs main_args(argc, argv);
  CefRefPtr<SpikeApp> app = new SpikeApp();
  int code = CefExecuteProcess(main_args, app, nullptr);
  // Zygote-forked children get a fresh stack canary (Chromium's
  // --change-stack-guard-on-fork), so returning through this pre-fork main()
  // frame trips -fstack-protector ("*** stack smashing detected ***").
  // Leave without running main's epilogue.
  if (code >= 0) _exit(code);

  ParseOptions(argc, argv);
  mkdir(g_opts.out_dir.c_str(), 0755);
  Log("CEF %s (Chromium %d.%d.%d.%d)", CEF_VERSION, CHROME_VERSION_MAJOR,
      CHROME_VERSION_MINOR, CHROME_VERSION_BUILD, CHROME_VERSION_PATCH);
  const char* xdg = getenv("XDG_SESSION_TYPE");
  Log("XDG_SESSION_TYPE=%s WAYLAND_DISPLAY=%s DISPLAY=%s GDK_BACKEND=%s",
      xdg ? xdg : "", getenv("WAYLAND_DISPLAY") ?: "", getenv("DISPLAY") ?: "",
      getenv("GDK_BACKEND") ?: "");
  Log("options: url=%s script=%s shared_texture=%d size=%dx%d fps=%d sandbox=%s busy_ms=%d",
      g_opts.url.c_str(), g_opts.script.c_str(), g_opts.shared_texture,
      g_opts.width, g_opts.height, g_opts.frame_rate,
      g_opts.no_sandbox ? "off" : "on", g_opts.busy_ms);

  // gtk_init may rewrite argv; CEF keeps using the original main_args.
  std::vector<char*> gtk_argv(argv, argv + argc);
  int gtk_argc = argc;
  char** gtk_argvp = gtk_argv.data();
  gtk_init(&gtk_argc, &gtk_argvp);
  GdkDisplay* disp = gdk_display_get_default();
  Log("GDK display backend: %s", G_OBJECT_TYPE_NAME(disp));

  GtkWidget* win = gtk_window_new(GTK_WINDOW_TOPLEVEL);
  gtk_window_set_title(GTK_WINDOW(win), "CEF OSR spike");
  gtk_window_set_default_size(GTK_WINDOW(win), g_opts.width, g_opts.height);
  g_signal_connect(win, "destroy", G_CALLBACK(OnWindowDestroy), nullptr);
  // On Wayland GTK3 GL is EGL, so import straight into a GtkGLArea. On X11 it
  // is GLX, and Mesa won't make an EGL context current next to it, so use a
  // plain drawing area plus our own surfaceless EGL context.
  bool wayland = strstr(G_OBJECT_TYPE_NAME(disp), "Wayland") != nullptr;
  g_area = wayland ? gtk_gl_area_new() : gtk_drawing_area_new();
  gtk_widget_set_can_focus(g_area, TRUE);
  gtk_widget_add_events(g_area, GDK_POINTER_MOTION_MASK | GDK_BUTTON_PRESS_MASK |
                                    GDK_BUTTON_RELEASE_MASK | GDK_SCROLL_MASK |
                                    GDK_SMOOTH_SCROLL_MASK | GDK_KEY_PRESS_MASK |
                                    GDK_KEY_RELEASE_MASK | GDK_LEAVE_NOTIFY_MASK |
                                    GDK_FOCUS_CHANGE_MASK);
  if (wayland) {
    g_signal_connect(g_area, "realize", G_CALLBACK(OnRealize), nullptr);
    g_signal_connect(g_area, "render", G_CALLBACK(OnRender), nullptr);
  } else {
    g_signal_connect(g_area, "draw", G_CALLBACK(OnDraw), nullptr);
    frames::InitHeadlessForWidget(g_area);
  }
  g_signal_connect(g_area, "size-allocate", G_CALLBACK(OnSizeAllocate), nullptr);
  g_signal_connect(g_area, "motion-notify-event", G_CALLBACK(OnMotion), nullptr);
  g_signal_connect(g_area, "leave-notify-event", G_CALLBACK(OnLeave), nullptr);
  g_signal_connect(g_area, "button-press-event", G_CALLBACK(OnButton), nullptr);
  g_signal_connect(g_area, "button-release-event", G_CALLBACK(OnButton), nullptr);
  g_signal_connect(g_area, "scroll-event", G_CALLBACK(OnScroll), nullptr);
  g_signal_connect(g_area, "key-press-event", G_CALLBACK(OnKeyPress), nullptr);
  g_signal_connect(g_area, "key-release-event", G_CALLBACK(OnKeyRelease), nullptr);
  g_signal_connect(g_area, "focus-in-event", G_CALLBACK(OnFocus), nullptr);
  g_signal_connect(g_area, "focus-out-event", G_CALLBACK(OnFocus), nullptr);
  gtk_container_add(GTK_CONTAINER(win), g_area);

  g_im = gtk_im_multicontext_new();
  g_signal_connect(g_im, "commit", G_CALLBACK(OnImCommit), nullptr);
  g_signal_connect(g_im, "preedit-changed", G_CALLBACK(OnImPreedit), nullptr);

  g_client = new SpikeClient();
  g_client->SetViewSize(g_opts.width, g_opts.height, 1.0f);
  gtk_widget_show_all(win);
  gtk_im_context_set_client_window(g_im, gtk_widget_get_window(g_area));
  gtk_widget_grab_focus(g_area);
  Log("frame import mode: %s", frames::Mode());

  CefSettings settings;
  settings.windowless_rendering_enabled = true;
  settings.external_message_pump = true;
  settings.multi_threaded_message_loop = false;
  settings.no_sandbox = g_opts.no_sandbox;
  std::string cache = OutPath("cache");
  char abs[PATH_MAX];
  if (realpath(g_opts.out_dir.c_str(), abs)) cache = std::string(abs) + "/cache";
  CefString(&settings.root_cache_path) = cache;
  CefString(&settings.log_file) = OutPath("cef_debug.log");
  settings.log_severity = g_opts.log_info ? LOGSEVERITY_INFO : LOGSEVERITY_WARNING;
  if (!g_opts.user_agent.empty())
    CefString(&settings.user_agent) = g_opts.user_agent;
  if (!CefInitialize(main_args, settings, app, nullptr)) {
    Log("CefInitialize failed: exit code %d", CefGetExitCode());
    return 1;
  }
  pump::Init();

  CefWindowInfo wi;
  wi.SetAsWindowless(0);
  wi.shared_texture_enabled = g_opts.shared_texture;
  CefBrowserSettings bs;
  bs.windowless_frame_rate = g_opts.frame_rate;
  bs.background_color = CefColorSetARGB(255, 255, 255, 255);
  CefBrowserHost::CreateBrowser(wi, g_client, g_opts.url, bs, nullptr, nullptr);

  if (g_opts.duration_s > 0)
    g_timeout_add_seconds(guint(g_opts.duration_s), OnDeadline, nullptr);

  gtk_main();

  pump::Stop();
  pump::PrintStats();
  frames::PrintStats();
  g_client = nullptr;
  CefShutdown();
  Log("clean shutdown");
  return 0;
}
