#include "client.h"

#include <drm_fourcc.h>
#include <gtk/gtk.h>
#include <sys/stat.h>
#include <unistd.h>

#include "spike.h"

namespace {

// cef_color_type_t -> DRM fourcc. DRM fourccs name the packed 32-bit
// little-endian word, so BGRA bytes in memory are DRM_FORMAT_ARGB8888.
uint32_t ToFourcc(cef_color_type_t t) {
  switch (t) {
    case CEF_COLOR_TYPE_BGRA_8888: return DRM_FORMAT_ARGB8888;
    case CEF_COLOR_TYPE_RGBA_8888: return DRM_FORMAT_ABGR8888;
    default: return 0;
  }
}
const char* ColorName(cef_color_type_t t) {
  switch (t) {
    case CEF_COLOR_TYPE_BGRA_8888: return "CEF_COLOR_TYPE_BGRA_8888";
    case CEF_COLOR_TYPE_RGBA_8888: return "CEF_COLOR_TYPE_RGBA_8888";
    default: return "?";
  }
}

std::string DescribeFd(int fd) {
  char link[64], target[256] = {0};
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  ssize_t n = readlink(link, target, sizeof target - 1);
  if (n < 0) return "(invalid fd)";
  return target;
}

std::string PermBits(uint32_t p) {
  static const char* names[] = {
      "AR_SESSION", "CAMERA_PAN_TILT_ZOOM", "CAMERA_STREAM",
      "CAPTURED_SURFACE_CONTROL", "CLIPBOARD", "TOP_LEVEL_STORAGE_ACCESS",
      "DISK_QUOTA", "LOCAL_FONTS", "GEOLOCATION", "HAND_TRACKING",
      "IDENTITY_PROVIDER", "IDLE_DETECTION", "MIC_STREAM", "MIDI_SYSEX",
      "MULTIPLE_DOWNLOADS", "NOTIFICATIONS", "KEYBOARD_LOCK", "POINTER_LOCK",
      "PROTECTED_MEDIA_IDENTIFIER", "REGISTER_PROTOCOL_HANDLER",
      "STORAGE_ACCESS", "VR_SESSION", "WEB_APP_INSTALLATION",
      "WINDOW_MANAGEMENT", "FILE_SYSTEM_ACCESS", "LOCAL_NETWORK_ACCESS",
      "LOCAL_NETWORK", "LOOPBACK_NETWORK", "SENSORS", "AMBIENT_LOGIN"};
  std::string s;
  for (int i = 0; i < 30; ++i)
    if (p & (1u << i)) s += std::string(s.empty() ? "" : "|") + names[i];
  return s.empty() ? "NONE" : s;
}

}  // namespace

void SpikeClient::SetViewSize(int w, int h, float scale) {
  view_w_ = w;
  view_h_ = h;
  scale_ = scale;
}

void SpikeClient::GetViewRect(CefRefPtr<CefBrowser>, CefRect& rect) {
  rect = CefRect(0, 0, view_w_, view_h_);
}

bool SpikeClient::GetScreenInfo(CefRefPtr<CefBrowser>, CefScreenInfo& info) {
  info.device_scale_factor = scale_;
  info.rect = CefRect(0, 0, view_w_, view_h_);
  info.available_rect = info.rect;
  return true;
}

bool SpikeClient::GetScreenPoint(CefRefPtr<CefBrowser>, int x, int y, int& sx,
                                 int& sy) {
  sx = x;
  sy = y;
  return true;
}

void SpikeClient::OnPopupShow(CefRefPtr<CefBrowser>, bool show) {
  Log("OnPopupShow(%d) (e.g. <select> dropdown drawn as PET_POPUP)", show);
}
void SpikeClient::OnPopupSize(CefRefPtr<CefBrowser>, const CefRect& r) {
  Log("OnPopupSize %d,%d %dx%d", r.x, r.y, r.width, r.height);
}

void SpikeClient::OnPaint(CefRefPtr<CefBrowser>, PaintElementType type,
                          const RectList& dirty, const void* buffer, int w,
                          int h) {
  ++cpu_frames_;
  if (cpu_frames_ <= 3 || cpu_frames_ % 300 == 0)
    Log("OnPaint #%d type=%s %dx%d dirty_rects=%zu (BGRA CPU buffer, stride=%d)",
        cpu_frames_, type == PET_VIEW ? "VIEW" : "POPUP", w, h, dirty.size(),
        w * 4);
  if (type != PET_VIEW) return;
  std::string dump;
  if (cpu_dumped_ < g_opts.dump_frames && cpu_frames_ >= 2) {
    dump = OutPath("onpaint-frame" + std::to_string(cpu_dumped_++) + ".png");
  }
  if (dump.empty()) {
    std::string n = scripts::TakeDumpName();
    if (!n.empty()) dump = OutPath("onpaint-" + n);
  }
  frames::UploadCpu(buffer, w, h, dump);
  scripts::OnPaintFrame(false);
}

void SpikeClient::OnAcceleratedPaint(CefRefPtr<CefBrowser>,
                                     PaintElementType type,
                                     const RectList& dirty,
                                     const CefAcceleratedPaintInfo& info) {
  ++accel_frames_;
  int64_t now = NowUs();
  bool verbose = accel_frames_ <= 3 || accel_frames_ % 300 == 0;
  int w = info.extra.coded_size.width, h = info.extra.coded_size.height;
  if (verbose) {
    const CefRect d0 = dirty.empty() ? CefRect() : dirty[0];
    Log("OnAcceleratedPaint #%d type=%s dirty_rects=%zu [0]=%d,%d %dx%d since_last=%.1fms",
        accel_frames_, type == PET_VIEW ? "VIEW" : "POPUP", dirty.size(),
        d0.x, d0.y, d0.width, d0.height,
        last_frame_us_ ? (now - last_frame_us_) / 1000.0 : 0.0);
    Log("  plane_count=%d format=%s (-> DRM %s) modifier=0x%016llx", info.plane_count,
        ColorName(info.format),
        info.format == CEF_COLOR_TYPE_BGRA_8888 ? "ARGB8888" : "ABGR8888",
        (unsigned long long)info.modifier);
    for (int i = 0; i < info.plane_count; ++i) {
      const auto& p = info.planes[i];
      Log("  plane[%d] fd=%d (%s) stride=%u offset=%llu size=%llu", i, p.fd,
          DescribeFd(p.fd).c_str(), p.stride, (unsigned long long)p.offset,
          (unsigned long long)p.size);
    }
    Log("  extra: coded_size=%dx%d visible_rect=%d,%d %dx%d content_rect=%d,%d "
        "%dx%d source_size=%dx%d capture_update_rect=%d,%d %dx%d timestamp=%llu",
        w, h, info.extra.visible_rect.x, info.extra.visible_rect.y,
        info.extra.visible_rect.width, info.extra.visible_rect.height,
        info.extra.content_rect.x, info.extra.content_rect.y,
        info.extra.content_rect.width, info.extra.content_rect.height,
        info.extra.source_size.width, info.extra.source_size.height,
        info.extra.capture_update_rect.x, info.extra.capture_update_rect.y,
        info.extra.capture_update_rect.width,
        info.extra.capture_update_rect.height,
        (unsigned long long)info.extra.timestamp);
  }
  last_frame_us_ = now;
  if (type != PET_VIEW) {
    // Popup widgets (<select>) arrive as a separate dmabuf the embedder must
    // composite at the OnPopupSize rect.
    static int popups = 0;
    if (++popups <= 3)
      Log("  POPUP dmabuf #%d: %dx%d planes=%d fd=%d stride=%u modifier=0x%016llx",
          popups, w, h, info.plane_count, info.planes[0].fd, info.planes[0].stride,
          (unsigned long long)info.modifier);
    return;
  }
  frames::DmabufPlane planes[4];
  for (int i = 0; i < info.plane_count && i < 4; ++i)
    planes[i] = {info.planes[i].fd, info.planes[i].stride, info.planes[i].offset,
                 info.planes[i].size};
  std::string dump;
  if (accel_dumped_ < g_opts.dump_frames && accel_frames_ >= 2)
    dump = OutPath("dmabuf-frame" + std::to_string(accel_dumped_++) + ".png");
  if (dump.empty()) {
    std::string n = scripts::TakeDumpName();
    if (!n.empty()) dump = OutPath("dmabuf-" + n);
  }
  bool ok = frames::ImportDmabuf(w, h, ToFourcc(info.format), info.modifier,
                                 planes, info.plane_count, dump);
  if (verbose) Log("  import into EGL/GL: %s", ok ? "OK" : "FAILED");
  scripts::OnPaintFrame(true);
}

void SpikeClient::OnImeCompositionRangeChanged(CefRefPtr<CefBrowser>,
                                               const CefRange& range,
                                               const RectList& bounds) {
  std::string b;
  for (auto& r : bounds)
    b += " [" + std::to_string(r.x) + "," + std::to_string(r.y) + " " +
         std::to_string(r.width) + "x" + std::to_string(r.height) + "]";
  Log("OnImeCompositionRangeChanged range=%u-%u bounds:%s", range.from,
      range.to, b.c_str());
}

void SpikeClient::OnTextSelectionChanged(CefRefPtr<CefBrowser>,
                                         const CefString& text,
                                         const CefRange& range) {
  Log("OnTextSelectionChanged '%s' %u-%u", text.ToString().c_str(), range.from,
      range.to);
}

void SpikeClient::OnVirtualKeyboardRequested(CefRefPtr<CefBrowser>,
                                             TextInputMode mode) {
  Log("OnVirtualKeyboardRequested mode=%d (text input focus changed)", mode);
}

bool SpikeClient::OnBeforePopup(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>, int,
                                const CefString& target_url, const CefString&,
                                CefLifeSpanHandler::WindowOpenDisposition, bool user_gesture,
                                const CefPopupFeatures&, CefWindowInfo&,
                                CefRefPtr<CefClient>&, CefBrowserSettings&,
                                CefRefPtr<CefDictionaryValue>&, bool*) {
  Log("OnBeforePopup url=%s gesture=%d (blocked in spike)",
      target_url.ToString().c_str(), user_gesture);
  return true;
}

void SpikeClient::OnAfterCreated(CefRefPtr<CefBrowser> browser) {
  Log("browser created (id %d, runtime style %s)", browser->GetIdentifier(),
      browser->GetHost()->GetRuntimeStyle() == CEF_RUNTIME_STYLE_ALLOY ? "alloy"
                                                                        : "chrome");
  SetBrowser(browser);
  browser->GetHost()->SetFocus(true);
}

void SpikeClient::OnBeforeClose(CefRefPtr<CefBrowser>) {
  Log("browser closing");
  SetBrowser(nullptr);
  gtk_main_quit();
}

void SpikeClient::OnLoadEnd(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> frame,
                            int http_status) {
  std::string url = frame->GetURL();
  Log("OnLoadEnd %s frame url=%s status=%d", frame->IsMain() ? "main" : "sub",
      url.c_str(), http_status);
  if (frame->IsMain()) scripts::OnMainFrameLoaded(url, http_status);
}

void SpikeClient::OnLoadError(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> frame,
                              ErrorCode code, const CefString& text,
                              const CefString& url) {
  Log("OnLoadError %d %s url=%s", int(code), text.ToString().c_str(),
      url.ToString().c_str());
}

bool SpikeClient::OnConsoleMessage(CefRefPtr<CefBrowser>, cef_log_severity_t,
                                   const CefString& message, const CefString&,
                                   int) {
  std::string m = message;
  Log("[console] %s", m.c_str());
  scripts::OnConsole(m);
  return true;
}

void SpikeClient::OnAddressChange(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> f,
                                  const CefString& url) {
  if (f->IsMain()) Log("address -> %s", url.ToString().c_str());
}

void SpikeClient::OnTitleChange(CefRefPtr<CefBrowser>, const CefString& t) {
  Log("title -> %s", t.ToString().c_str());
}

bool SpikeClient::OnCursorChange(CefRefPtr<CefBrowser>, CefCursorHandle,
                                 cef_cursor_type_t type, const CefCursorInfo&) {
  static int last = -1;
  if (int(type) != last) Log("OnCursorChange type=%d", int(type));
  last = int(type);
  return false;
}

bool SpikeClient::OnRequestMediaAccessPermission(
    CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>, const CefString& origin,
    uint32_t requested, CefRefPtr<CefMediaAccessCallback>) {
  Log("OnRequestMediaAccessPermission origin=%s requested=0x%x",
      origin.ToString().c_str(), requested);
  return false;  // default handling (deny)
}

bool SpikeClient::OnShowPermissionPrompt(
    CefRefPtr<CefBrowser>, uint64_t id, const CefString& origin,
    uint32_t requested, CefRefPtr<CefPermissionPromptCallback>) {
  Log("OnShowPermissionPrompt id=%llu origin=%s permissions=%s",
      (unsigned long long)id, origin.ToString().c_str(),
      PermBits(requested).c_str());
  return false;  // default handling
}

void SpikeClient::OnDismissPermissionPrompt(CefRefPtr<CefBrowser>, uint64_t id,
                                            cef_permission_request_result_t r) {
  Log("OnDismissPermissionPrompt id=%llu result=%d", (unsigned long long)id,
      int(r));
}

bool SpikeClient::OnFileDialog(CefRefPtr<CefBrowser>, FileDialogMode mode,
                               const CefString& title, const CefString&,
                               const std::vector<CefString>&,
                               const std::vector<CefString>&,
                               const std::vector<CefString>&,
                               CefRefPtr<CefFileDialogCallback> cb) {
  Log("OnFileDialog mode=%d title=%s (cancelled by spike)", int(mode),
      title.ToString().c_str());
  cb->Cancel();
  return true;
}

bool SpikeClient::OnJSDialog(CefRefPtr<CefBrowser>, const CefString& origin,
                             JSDialogType type, const CefString& msg,
                             const CefString&, CefRefPtr<CefJSDialogCallback> cb,
                             bool&) {
  Log("OnJSDialog type=%d origin=%s msg=%s (auto-accepted)", int(type),
      origin.ToString().c_str(), msg.ToString().c_str());
  cb->Continue(true, "");
  return true;
}

void SpikeClient::OnRenderProcessTerminated(CefRefPtr<CefBrowser>,
                                            TerminationStatus status, int code,
                                            const CefString& s) {
  Log("OnRenderProcessTerminated status=%d code=%d %s", int(status), code,
      s.ToString().c_str());
}
