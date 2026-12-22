// Shared declarations for the CEF off-screen spike.
#pragma once

#include <cstdint>
#include <functional>
#include <string>

#include "include/cef_browser.h"

struct Options {
  std::string url = "about:blank";
  std::string script;          // scripted scenario name (see scripts.cc)
  std::string out_dir = "out";  // logs, PNGs, cache
  std::string user_agent;       // empty = CEF default
  bool shared_texture = true;   // OnAcceleratedPaint (dmabuf) vs OnPaint
  bool no_sandbox = false;
  bool log_info = false;        // CEF log_severity INFO (enables --vmodule)
  int width = 1024;
  int height = 768;
  int frame_rate = 60;
  int duration_s = 0;  // 0 = until the script/window ends it
  int busy_ms = 0;     // simulate Gecko main-thread work every 16 ms
  int dump_frames = 2;  // number of frames to save as PNG per paint path
};

extern Options g_opts;

// Logging: timestamped (ms since start), to stderr and <out>/spike.log.
void Log(const char* fmt, ...) __attribute__((format(printf, 1, 2)));
int64_t NowUs();
std::string OutPath(const std::string& name);
bool SavePngRGBA(const std::string& path, const uint8_t* rgba, int w, int h,
                 int stride);

// The single browser (set once created).
CefRefPtr<CefBrowser> GetBrowser();
void SetBrowser(CefRefPtr<CefBrowser> browser);
void RequestQuit();  // close browser, then leave the GLib loop

// GL / dmabuf side (gl_import.cc). All on the main (CEF UI) thread.
namespace frames {
struct DmabufPlane {
  int fd;
  uint32_t stride;
  uint64_t offset;
  uint64_t size;
};
void OnGLAreaRealized(void* gl_area);  // GtkGLArea*
void InitHeadlessForWidget(void* drawing_area);  // X11: GtkDrawingArea*
bool DrawCairo(void* cr);
bool OnGLAreaRender(int fb_width, int fb_height);
// Import a dmabuf frame, copy it into a texture we own. Returns false on
// failure (logged).
bool ImportDmabuf(int width, int height, uint32_t drm_fourcc,
                  uint64_t modifier, const DmabufPlane* planes,
                  int plane_count, const std::string& dump_png);
void UploadCpu(const void* bgra, int width, int height,
               const std::string& dump_png);
const char* Mode();  // "gtk-egl", "headless-egl", "none"
void PrintStats();
}  // namespace frames

// Message pump (pump.cc).
namespace pump {
void Init();
void OnScheduleWork(int64_t delay_ms);  // any thread
void Stop();
void PrintStats();
}  // namespace pump

// Scenario scripts (scripts.cc).
namespace scripts {
void OnMainFrameLoaded(const std::string& url, int http_status);
void OnConsole(const std::string& message);
void OnPaintFrame(bool accelerated);
// One-shot dump requested by a script ("" = none). The next frame is saved.
std::string TakeDumpName();
}  // namespace scripts
