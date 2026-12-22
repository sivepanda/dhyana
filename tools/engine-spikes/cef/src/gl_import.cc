// dmabuf -> EGLImage -> GL texture import, plus CPU-buffer upload.
//
// With GTK on Wayland, GtkGLArea runs on EGL, so we import straight into the
// widget's context and blit to the window. On X11 GTK3 uses GLX; there we
// create our own surfaceless EGL context, import there and only verify the
// result by reading it back to a PNG.
//
// CEF's contract (cef_render_handler.h, OnAcceleratedPaint): the buffer goes
// back to CEF's pool when the callback returns, so we must copy it into a
// texture we own before returning. We do a GPU blit and glFinish() (a real
// integration would use a fence instead of glFinish).
#include <drm_fourcc.h>
#include <epoxy/egl.h>
#include <epoxy/gl.h>
#include <gtk/gtk.h>

#include <algorithm>
#include <map>
#include <vector>

#include "spike.h"

namespace frames {
namespace {

enum class ModeT { kNone, kGtkEgl, kHeadlessEgl };
ModeT g_mode = ModeT::kNone;
GtkGLArea* g_area = nullptr;
EGLDisplay g_dpy = EGL_NO_DISPLAY;
EGLContext g_headless_ctx = EGL_NO_CONTEXT;

GLuint g_tex = 0;  // texture we own; holds the latest frame
GLuint g_fbo_read = 0, g_fbo_draw = 0;
int g_tex_w = 0, g_tex_h = 0;
bool g_have_frame = false;
bool g_window_png_saved = false;
std::vector<double> g_import_ms;
std::map<uint32_t, bool> g_logged_formats;
// X11 mode: a GtkDrawingArea shows a CPU readback of the imported texture
// (display only; the import itself stays on the GPU).
GtkWidget* g_draw_widget = nullptr;
std::vector<uint8_t> g_display_bgra;
int g_display_w = 0, g_display_h = 0;

void UpdateCairoDisplay() {
  if (!g_draw_widget) return;
  g_display_w = g_tex_w;
  g_display_h = g_tex_h;
  g_display_bgra.resize(size_t(g_tex_w) * g_tex_h * 4);
  glBindFramebuffer(GL_READ_FRAMEBUFFER, g_fbo_read);
  glFramebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0,
                         GL_TEXTURE_2D, g_tex, 0);
  glPixelStorei(GL_PACK_ALIGNMENT, 1);
  glReadPixels(0, 0, g_tex_w, g_tex_h, GL_BGRA, GL_UNSIGNED_BYTE,
               g_display_bgra.data());
  gtk_widget_queue_draw(g_draw_widget);
}

std::string FourccStr(uint32_t f) {
  char s[5] = {char(f & 0xff), char((f >> 8) & 0xff), char((f >> 16) & 0xff),
               char((f >> 24) & 0xff), 0};
  return s;
}

bool MakeCurrent() {
  if (g_mode == ModeT::kGtkEgl) {
    gtk_gl_area_make_current(g_area);
    return gtk_gl_area_get_error(g_area) == nullptr;
  }
  if (g_mode == ModeT::kHeadlessEgl) {
    if (eglMakeCurrent(g_dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, g_headless_ctx))
      return true;
    Log("eglMakeCurrent(headless) failed: 0x%x", eglGetError());
  }
  return false;
}

void EnsureTexture(int w, int h) {
  if (!g_tex) {
    glGenTextures(1, &g_tex);
    glGenFramebuffers(1, &g_fbo_read);
    glGenFramebuffers(1, &g_fbo_draw);
  }
  if (w == g_tex_w && h == g_tex_h) return;
  glBindTexture(GL_TEXTURE_2D, g_tex);
  glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE,
               nullptr);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
  g_tex_w = w;
  g_tex_h = h;
}

void ReadbackOwnedToPng(const std::string& path) {
  std::vector<uint8_t> px(size_t(g_tex_w) * g_tex_h * 4);
  glBindFramebuffer(GL_READ_FRAMEBUFFER, g_fbo_read);
  glFramebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0,
                         GL_TEXTURE_2D, g_tex, 0);
  glPixelStorei(GL_PACK_ALIGNMENT, 1);
  glReadPixels(0, 0, g_tex_w, g_tex_h, GL_RGBA, GL_UNSIGNED_BYTE, px.data());
  // Rows were copied from the dmabuf top-first, so row 0 is the top.
  SavePngRGBA(path, px.data(), g_tex_w, g_tex_h, g_tex_w * 4);
}

bool HasExt(const char* exts, const char* name) {
  return exts && strstr(exts, name) != nullptr;
}

void LogEglInfo() {
  const char* exts = eglQueryString(g_dpy, EGL_EXTENSIONS);
  Log("EGL vendor=%s version=%s", eglQueryString(g_dpy, EGL_VENDOR),
      eglQueryString(g_dpy, EGL_VERSION));
  Log("EGL ext: image_dma_buf_import=%d modifiers=%d  GL renderer=%s version=%s",
      HasExt(exts, "EGL_EXT_image_dma_buf_import"),
      HasExt(exts, "EGL_EXT_image_dma_buf_import_modifiers"),
      (const char*)glGetString(GL_RENDERER), (const char*)glGetString(GL_VERSION));
}

void LogSupportedModifiers(uint32_t fourcc, uint64_t cef_modifier) {
  if (g_logged_formats[fourcc]) return;
  g_logged_formats[fourcc] = true;
  if (!epoxy_has_egl_extension(g_dpy, "EGL_EXT_image_dma_buf_import_modifiers"))
    return;
  EGLint n = 0;
  eglQueryDmaBufModifiersEXT(g_dpy, fourcc, 0, nullptr, nullptr, &n);
  std::vector<EGLuint64KHR> mods(n);
  std::vector<EGLBoolean> ext_only(n);
  eglQueryDmaBufModifiersEXT(g_dpy, fourcc, n, mods.data(), ext_only.data(), &n);
  std::string s;
  bool found = false;
  for (int i = 0; i < n; ++i) {
    char b[64];
    snprintf(b, sizeof b, " 0x%016llx%s", (unsigned long long)mods[i],
             ext_only[i] ? "(ext-only)" : "");
    s += b;
    if (mods[i] == cef_modifier) found = true;
  }
  Log("EGL importable modifiers for %s (%d):%s", FourccStr(fourcc).c_str(), n,
      s.c_str());
  Log("CEF modifier 0x%016llx is %sin the EGL list", (unsigned long long)cef_modifier,
      found ? "" : "NOT ");
}

bool InitHeadless() {
  g_dpy = eglGetPlatformDisplayEXT(EGL_PLATFORM_SURFACELESS_MESA,
                                   EGL_DEFAULT_DISPLAY, nullptr);
  if (g_dpy == EGL_NO_DISPLAY || !eglInitialize(g_dpy, nullptr, nullptr)) {
    Log("headless EGL: no surfaceless display (0x%x)", eglGetError());
    return false;
  }
  eglBindAPI(EGL_OPENGL_API);
  const EGLint attrs[] = {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_NONE};
  g_headless_ctx =
      eglCreateContext(g_dpy, EGL_NO_CONFIG_KHR, EGL_NO_CONTEXT, attrs);
  if (g_headless_ctx == EGL_NO_CONTEXT) {
    Log("headless EGL: context creation failed (0x%x)", eglGetError());
    return false;
  }
  g_mode = ModeT::kHeadlessEgl;
  MakeCurrent();
  LogEglInfo();
  return true;
}

}  // namespace

const char* Mode() {
  switch (g_mode) {
    case ModeT::kGtkEgl: return "gtk-egl";
    case ModeT::kHeadlessEgl: return "headless-egl";
    default: return "none";
  }
}

void OnGLAreaRealized(void* area) {
  g_area = GTK_GL_AREA(area);
  gtk_gl_area_make_current(g_area);
  if (GError* e = gtk_gl_area_get_error(g_area)) {
    Log("GtkGLArea error: %s", e->message);
  } else if (eglGetCurrentContext() != EGL_NO_CONTEXT) {
    g_mode = ModeT::kGtkEgl;
    g_dpy = eglGetCurrentDisplay();
    Log("GtkGLArea is on EGL: importing dmabufs into the window's context");
    LogEglInfo();
    return;
  } else {
    Log("GtkGLArea is not on EGL (GLX on X11?): using a headless EGL context");
  }
  InitHeadless();
}

void InitHeadlessForWidget(void* drawing_area) {
  g_draw_widget = GTK_WIDGET(drawing_area);
  Log("GDK is not on Wayland: using a headless (surfaceless) EGL context; the "
      "window shows a readback of the imported texture");
  InitHeadless();
}

bool DrawCairo(void* cr_ptr) {
  auto* cr = static_cast<cairo_t*>(cr_ptr);
  if (g_display_bgra.empty()) return false;
  cairo_surface_t* surf = cairo_image_surface_create_for_data(
      g_display_bgra.data(), CAIRO_FORMAT_ARGB32, g_display_w, g_display_h,
      g_display_w * 4);
  cairo_set_source_surface(cr, surf, 0, 0);
  cairo_paint(cr);
  cairo_surface_destroy(surf);
  if (!g_window_png_saved && g_opts.dump_frames > 0) {
    g_window_png_saved = true;
    std::vector<uint8_t> rgba(g_display_bgra.size());
    for (size_t i = 0; i < rgba.size(); i += 4) {
      rgba[i] = g_display_bgra[i + 2];
      rgba[i + 1] = g_display_bgra[i + 1];
      rgba[i + 2] = g_display_bgra[i];
      rgba[i + 3] = 255;
    }
    SavePngRGBA(OutPath("window-cairo.png"), rgba.data(), g_display_w,
                g_display_h, g_display_w * 4);
  }
  return true;
}

bool ImportDmabuf(int w, int h, uint32_t fourcc, uint64_t modifier,
                  const DmabufPlane* planes, int n, const std::string& dump) {
  if (!MakeCurrent()) return false;
  LogSupportedModifiers(fourcc, modifier);
  static const EGLint kFd[] = {EGL_DMA_BUF_PLANE0_FD_EXT, EGL_DMA_BUF_PLANE1_FD_EXT,
                               EGL_DMA_BUF_PLANE2_FD_EXT, EGL_DMA_BUF_PLANE3_FD_EXT};
  static const EGLint kOff[] = {EGL_DMA_BUF_PLANE0_OFFSET_EXT, EGL_DMA_BUF_PLANE1_OFFSET_EXT,
                                EGL_DMA_BUF_PLANE2_OFFSET_EXT, EGL_DMA_BUF_PLANE3_OFFSET_EXT};
  static const EGLint kPitch[] = {EGL_DMA_BUF_PLANE0_PITCH_EXT, EGL_DMA_BUF_PLANE1_PITCH_EXT,
                                  EGL_DMA_BUF_PLANE2_PITCH_EXT, EGL_DMA_BUF_PLANE3_PITCH_EXT};
  static const EGLint kModLo[] = {
      EGL_DMA_BUF_PLANE0_MODIFIER_LO_EXT, EGL_DMA_BUF_PLANE1_MODIFIER_LO_EXT,
      EGL_DMA_BUF_PLANE2_MODIFIER_LO_EXT, EGL_DMA_BUF_PLANE3_MODIFIER_LO_EXT};
  static const EGLint kModHi[] = {
      EGL_DMA_BUF_PLANE0_MODIFIER_HI_EXT, EGL_DMA_BUF_PLANE1_MODIFIER_HI_EXT,
      EGL_DMA_BUF_PLANE2_MODIFIER_HI_EXT, EGL_DMA_BUF_PLANE3_MODIFIER_HI_EXT};
  bool use_mod = modifier != DRM_FORMAT_MOD_INVALID &&
                 epoxy_has_egl_extension(g_dpy, "EGL_EXT_image_dma_buf_import_modifiers");
  std::vector<EGLint> a = {EGL_WIDTH, w, EGL_HEIGHT, h, EGL_LINUX_DRM_FOURCC_EXT,
                           EGLint(fourcc)};
  for (int i = 0; i < n && i < 4; ++i) {
    a.insert(a.end(), {kFd[i], planes[i].fd, kOff[i], EGLint(planes[i].offset),
                       kPitch[i], EGLint(planes[i].stride)});
    if (use_mod)
      a.insert(a.end(), {kModLo[i], EGLint(modifier & 0xffffffff), kModHi[i],
                         EGLint(modifier >> 32)});
  }
  a.push_back(EGL_NONE);

  int64_t t0 = NowUs();
  EGLImageKHR img = eglCreateImageKHR(g_dpy, EGL_NO_CONTEXT, EGL_LINUX_DMA_BUF_EXT,
                                      nullptr, a.data());
  if (img == EGL_NO_IMAGE_KHR) {
    Log("eglCreateImageKHR(dmabuf) FAILED: 0x%x", eglGetError());
    return false;
  }
  GLuint src = 0;
  glGenTextures(1, &src);
  glBindTexture(GL_TEXTURE_2D, src);
  glEGLImageTargetTexture2DOES(GL_TEXTURE_2D, img);
  if (GLenum e = glGetError()) Log("glEGLImageTargetTexture2DOES error 0x%x", e);
  EnsureTexture(w, h);
  glBindFramebuffer(GL_READ_FRAMEBUFFER, g_fbo_read);
  glFramebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D,
                         src, 0);
  glBindFramebuffer(GL_DRAW_FRAMEBUFFER, g_fbo_draw);
  glFramebufferTexture2D(GL_DRAW_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D,
                         g_tex, 0);
  GLenum st = glCheckFramebufferStatus(GL_READ_FRAMEBUFFER);
  if (st != GL_FRAMEBUFFER_COMPLETE) Log("read FBO incomplete: 0x%x", st);
  glBlitFramebuffer(0, 0, w, h, 0, 0, w, h, GL_COLOR_BUFFER_BIT, GL_NEAREST);
  glFinish();  // the buffer returns to CEF's pool after we return
  glBindFramebuffer(GL_FRAMEBUFFER, 0);
  glDeleteTextures(1, &src);
  eglDestroyImageKHR(g_dpy, img);
  g_import_ms.push_back((NowUs() - t0) / 1000.0);
  if (GLenum e = glGetError()) Log("GL error after import 0x%x", e);
  if (!dump.empty()) ReadbackOwnedToPng(dump);
  UpdateCairoDisplay();
  g_have_frame = true;
  if (g_area) gtk_widget_queue_draw(GTK_WIDGET(g_area));
  return true;
}

void UploadCpu(const void* bgra, int w, int h, const std::string& dump) {
  if (!dump.empty()) {
    std::vector<uint8_t> rgba(size_t(w) * h * 4);
    auto* s = static_cast<const uint8_t*>(bgra);
    for (size_t i = 0; i < size_t(w) * h; ++i) {
      rgba[i * 4 + 0] = s[i * 4 + 2];
      rgba[i * 4 + 1] = s[i * 4 + 1];
      rgba[i * 4 + 2] = s[i * 4 + 0];
      rgba[i * 4 + 3] = s[i * 4 + 3];
    }
    SavePngRGBA(dump, rgba.data(), w, h, w * 4);
  }
  if (!MakeCurrent()) return;
  int64_t t0 = NowUs();
  EnsureTexture(w, h);
  glBindTexture(GL_TEXTURE_2D, g_tex);
  glPixelStorei(GL_UNPACK_ROW_LENGTH, w);
  glTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, w, h, GL_BGRA, GL_UNSIGNED_BYTE, bgra);
  glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);
  glFinish();
  g_import_ms.push_back((NowUs() - t0) / 1000.0);
  UpdateCairoDisplay();
  g_have_frame = true;
  if (g_area) gtk_widget_queue_draw(GTK_WIDGET(g_area));
}

bool OnGLAreaRender(int fb_w, int fb_h) {
  glClearColor(0.2f, 0.0f, 0.2f, 1.0f);
  glClear(GL_COLOR_BUFFER_BIT);
  if (g_mode != ModeT::kGtkEgl || !g_have_frame) return true;
  GLint target = 0;
  glGetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, &target);
  glBindFramebuffer(GL_READ_FRAMEBUFFER, g_fbo_read);
  glFramebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D,
                         g_tex, 0);
  glBindFramebuffer(GL_DRAW_FRAMEBUFFER, target);
  // Texture row 0 is the top of the page; the window framebuffer is
  // bottom-up, so flip vertically.
  glBlitFramebuffer(0, 0, g_tex_w, g_tex_h, 0, fb_h, fb_w, 0, GL_COLOR_BUFFER_BIT,
                    GL_LINEAR);
  if (!g_window_png_saved && g_opts.dump_frames > 0) {
    g_window_png_saved = true;
    std::vector<uint8_t> px(size_t(fb_w) * fb_h * 4), flipped(px.size());
    glBindFramebuffer(GL_READ_FRAMEBUFFER, target);
    glPixelStorei(GL_PACK_ALIGNMENT, 1);
    glReadPixels(0, 0, fb_w, fb_h, GL_RGBA, GL_UNSIGNED_BYTE, px.data());
    for (int y = 0; y < fb_h; ++y)
      memcpy(&flipped[size_t(y) * fb_w * 4], &px[size_t(fb_h - 1 - y) * fb_w * 4],
             size_t(fb_w) * 4);
    for (size_t i = 3; i < flipped.size(); i += 4) flipped[i] = 255;
    SavePngRGBA(OutPath("window-framebuffer.png"), flipped.data(), fb_w, fb_h,
                fb_w * 4);
  }
  glBindFramebuffer(GL_FRAMEBUFFER, target);
  return true;
}

void PrintStats() {
  if (g_import_ms.empty()) return;
  std::vector<double> v = g_import_ms;
  std::sort(v.begin(), v.end());
  double sum = 0;
  for (double x : v) sum += x;
  Log("frames: %zu imported/uploaded; copy time mean=%.3f p50=%.3f p95=%.3f "
      "max=%.3f ms (mode %s)",
      v.size(), sum / v.size(), v[v.size() / 2], v[size_t(v.size() * 0.95)],
      v.back(), Mode());
}

}  // namespace frames
