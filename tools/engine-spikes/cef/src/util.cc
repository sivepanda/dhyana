#include <gdk-pixbuf/gdk-pixbuf.h>

#include <cstdarg>
#include <cstdio>
#include <ctime>
#include <mutex>

#include "spike.h"

Options g_opts;

namespace {
FILE* g_logfile = nullptr;
std::mutex g_log_mutex;
int64_t g_start_us = NowUs();
CefRefPtr<CefBrowser> g_browser;
}  // namespace

int64_t NowUs() {
  timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return int64_t(ts.tv_sec) * 1000000 + ts.tv_nsec / 1000;
}

std::string OutPath(const std::string& name) {
  return g_opts.out_dir + "/" + name;
}

void Log(const char* fmt, ...) {
  char buf[8192];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(buf, sizeof(buf), fmt, ap);
  va_end(ap);
  std::lock_guard<std::mutex> lock(g_log_mutex);
  double t = (NowUs() - g_start_us) / 1000.0;
  fprintf(stderr, "[%9.1f] %s\n", t, buf);
  if (!g_logfile) {
    g_logfile = fopen(OutPath("spike.log").c_str(), "w");
  }
  if (g_logfile) {
    fprintf(g_logfile, "[%9.1f] %s\n", t, buf);
    fflush(g_logfile);
  }
}

bool SavePngRGBA(const std::string& path, const uint8_t* rgba, int w, int h,
                 int stride) {
  GdkPixbuf* pb = gdk_pixbuf_new_from_data(rgba, GDK_COLORSPACE_RGB, TRUE, 8,
                                           w, h, stride, nullptr, nullptr);
  GError* err = nullptr;
  bool ok = gdk_pixbuf_save(pb, path.c_str(), "png", &err, nullptr);
  if (!ok) {
    Log("png save %s failed: %s", path.c_str(), err ? err->message : "?");
    g_clear_error(&err);
  } else {
    Log("saved %s (%dx%d)", path.c_str(), w, h);
  }
  g_object_unref(pb);
  return ok;
}

CefRefPtr<CefBrowser> GetBrowser() { return g_browser; }
void SetBrowser(CefRefPtr<CefBrowser> browser) { g_browser = browser; }
