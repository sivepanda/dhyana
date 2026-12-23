/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef _GNU_SOURCE
#  define _GNU_SOURCE
#endif

#include "HostFrames.h"

#include <dlfcn.h>
#include <fcntl.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>

#include "HostCommon.h"

// Gecko's Linux sysroot has glibc headers older than memfd_create.
#include <sys/syscall.h>
#ifndef MFD_CLOEXEC
#  define MFD_CLOEXEC 0x0001U
#  define MFD_ALLOW_SEALING 0x0002U
#endif
#ifndef F_ADD_SEALS
#  define F_ADD_SEALS (1024 + 9)
#  define F_SEAL_SEAL 0x0001
#  define F_SEAL_SHRINK 0x0002
#  define F_SEAL_GROW 0x0004
#endif
#ifndef SYS_memfd_create
#  if defined(__x86_64__)
#    define SYS_memfd_create 319
#  elif defined(__aarch64__)
#    define SYS_memfd_create 279
#  endif
#endif

namespace dhyana {

namespace {
int MemfdCreate(const char* aName, unsigned aFlags) {
  return int(syscall(SYS_memfd_create, aName, aFlags));
}
}  // namespace

namespace {

IRect Union(const IRect& a, const IRect& b) {
  if (a.Empty()) return b;
  if (b.Empty()) return a;
  int x0 = std::min(a.x, b.x), y0 = std::min(a.y, b.y);
  int x1 = std::max(a.x + a.w, b.x + b.w), y1 = std::max(a.y + a.h, b.y + b.h);
  return IRect{x0, y0, x1 - x0, y1 - y0};
}

IRect Clip(const IRect& r, int w, int h) {
  int x0 = std::max(r.x, 0), y0 = std::max(r.y, 0);
  int x1 = std::min(r.x + r.w, w), y1 = std::min(r.y + r.h, h);
  if (x1 <= x0 || y1 <= y0) return IRect{};
  return IRect{x0, y0, x1 - x0, y1 - y0};
}

bool Contains(const IRect& a, const IRect& b) {
  return b.x >= a.x && b.y >= a.y && b.x + b.w <= a.x + a.w &&
         b.y + b.h <= a.y + a.h;
}

IRect ClippedBounds(const std::vector<IRect>& aRects, int w, int h) {
  IRect b;
  for (const IRect& r : aRects) b = Union(b, Clip(r, w, h));
  return b;
}

// Writes the fixed frame struct (with rectCount) and the rects: the damage
// list, or its bounds when it is long.
template <typename F>
void AppendDamage(Msg& aMsg, F& aFrame, const Damage& aDamage) {
  const auto& list = aDamage.Rects();
  bool bounds = list.size() > DHYANA_MAX_DIRTY_RECTS;
  aFrame.rectCount = bounds ? 1 : uint32_t(list.size());
  aMsg.Struct(aFrame);
  if (bounds) {
    IRect b = aDamage.Bounds();
    aMsg.Struct(DhyanaRect{b.x, b.y, b.w, b.h});
  } else {
    for (const IRect& r : list) aMsg.Struct(DhyanaRect{r.x, r.y, r.w, r.h});
  }
}

}  // namespace

void Damage::Add(const IRect& aRect) {
  if (aRect.Empty()) return;
  for (const IRect& r : mRects) {
    if (Contains(r, aRect)) return;
  }
  mRects.erase(std::remove_if(mRects.begin(), mRects.end(),
                              [&](const IRect& r) { return Contains(aRect, r); }),
               mRects.end());
  mRects.push_back(aRect);
  if (mRects.size() > DHYANA_MAX_DIRTY_RECTS) {
    IRect b = Bounds();
    mRects.clear();
    mRects.push_back(b);
  }
}

IRect Damage::Bounds() const {
  IRect b;
  for (const IRect& r : mRects) b = Union(b, r);
  return b;
}

// ---------------------------------------------------------------------------
// CPU path

bool ShmLayer::Setup(int aW, int aH) {
  Release();
  uint32_t stride = uint32_t(aW) * 4;
  size_t frame = size_t(stride) * size_t(aH);
  size_t half = (frame + 4095) & ~size_t(4095);
  int fd = MemfdCreate("dhyana-frame", MFD_CLOEXEC | MFD_ALLOW_SEALING);
  if (fd < 0) {
    Log(0, "memfd_create failed: %s", strerror(errno));
    return false;
  }
  if (ftruncate(fd, off_t(half * 2)) != 0) {
    Log(0, "ftruncate(%zu) failed: %s", half * 2, strerror(errno));
    close(fd);
    return false;
  }
  // Gecko maps it too; it must never shrink under that mapping.
  fcntl(fd, F_ADD_SEALS, F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_SEAL);
  void* map = mmap(nullptr, half * 2, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  if (map == MAP_FAILED) {
    Log(0, "mmap frame failed: %s", strerror(errno));
    close(fd);
    return false;
  }
  mMap = static_cast<uint8_t*>(map);
  mMapSize = half * 2;
  mW = aW;
  mH = aH;
  mStride = stride;
  mHalfSize = half;
  ++mGeneration;
  mBusy[0] = mBusy[1] = false;
  mLastSent = 1;
  mStale[0] = mStale[1] = IRect{0, 0, aW, aH};
  mPending.AddAll(aW, aH);
  mShadowValid = false;

  DhyanaFrameShmSetup s{};
  s.layer = mLayer;
  s.generation = mGeneration;
  s.width = uint32_t(aW);
  s.height = uint32_t(aH);
  s.stride = stride;
  s.format = DHYANA_FORMAT_BGRA8;
  s.halfSize = half;
  Msg(DHYANA_MSG_FRAME_SHM_SETUP, mViewId).Struct(s).Send({fd});
  Log(1, "view %u layer %u: shm generation %u, %dx%d", mViewId, mLayer,
      mGeneration, aW, aH);
  return true;
}

void ShmLayer::Release() {
  if (mMap) {
    munmap(mMap, mMapSize);
  }
  mMap = nullptr;
  mMapSize = 0;
  mW = mH = 0;
  mBusy[0] = mBusy[1] = false;
  mShadow.clear();
  mShadow.shrink_to_fit();
  mShadowValid = false;
  mPending.Clear();
}

void ShmLayer::Paint(const void* aBuffer, int aW, int aH,
                     const std::vector<IRect>& aDirty) {
  if (aW <= 0 || aH <= 0 || !aBuffer) return;
  if (!mMap || aW != mW || aH != mH) {
    if (!Setup(aW, aH)) return;
  }
  IRect dirty = ClippedBounds(aDirty, mW, mH);
  for (const IRect& r : aDirty) mPending.Add(Clip(r, mW, mH));
  mStale[0] = Union(mStale[0], dirty);
  mStale[1] = Union(mStale[1], dirty);

  const uint8_t* src = static_cast<const uint8_t*>(aBuffer);
  int half = -1;
  int preferred = 1 - mLastSent;
  if (!mBusy[preferred]) {
    half = preferred;
  } else if (!mBusy[mLastSent]) {
    half = mLastSent;
  }
  if (half < 0) {
    // Both halves are with Gecko. Keep this frame until an ack.
    size_t frame = size_t(mStride) * size_t(mH);
    IRect copy = dirty;
    if (mShadow.size() != frame) {
      mShadow.resize(frame);
      mShadowValid = false;
    }
    if (!mShadowValid) copy = IRect{0, 0, mW, mH};
    for (int y = copy.y; y < copy.y + copy.h; ++y) {
      size_t off = size_t(y) * mStride + size_t(copy.x) * 4;
      memcpy(mShadow.data() + off, src + off, size_t(copy.w) * 4);
    }
    mShadowValid = true;
    ++mFramesHeld;
    return;
  }
  Write(src, mStride, half);
  Send(half);
}

void ShmLayer::Write(const uint8_t* aSrc, uint32_t aSrcStride, int aHalf) {
  IRect r = Clip(mStale[aHalf], mW, mH);
  uint8_t* dst = mMap + mHalfSize * size_t(aHalf);
  if (r.x == 0 && r.w == mW && aSrcStride == mStride) {
    memcpy(dst + size_t(r.y) * mStride, aSrc + size_t(r.y) * aSrcStride,
           size_t(r.h) * mStride);
  } else {
    for (int y = r.y; y < r.y + r.h; ++y) {
      memcpy(dst + size_t(y) * mStride + size_t(r.x) * 4,
             aSrc + size_t(y) * aSrcStride + size_t(r.x) * 4, size_t(r.w) * 4);
    }
  }
  mStale[aHalf] = IRect{};
}

void ShmLayer::Send(int aHalf) {
  mBusy[aHalf] = true;
  mLastSent = aHalf;
  mShadowValid = false;
  Msg msg(DHYANA_MSG_FRAME_SHM, mViewId);
  DhyanaFrameShm f{};
  f.layer = mLayer;
  f.generation = mGeneration;
  f.half = uint32_t(aHalf);
  AppendDamage(msg, f, mPending);
  mPending.Clear();
  ++mFramesSent;
  msg.Send();
}

void ShmLayer::Ack(uint32_t aGeneration, uint32_t aHalf) {
  if (!mMap || aGeneration != mGeneration || aHalf > 1) return;
  mBusy[aHalf] = false;
  if (mShadowValid) {
    Write(mShadow.data(), mStride, int(aHalf));
    Send(int(aHalf));
  }
}

// ---------------------------------------------------------------------------
// GPU path: EGL on a GBM device, surfaceless GLES 3 context.

namespace {

typedef void* EGLDisplay;
typedef void* EGLContext;
typedef void* EGLConfig;
typedef void* EGLImage;
typedef void* EGLSurface;
typedef void* EGLSync;
typedef intptr_t EGLAttrib;
typedef int32_t EGLint;
typedef unsigned int EGLBoolean;
typedef unsigned int EGLenum;
typedef unsigned int GLuint;
typedef unsigned int GLenum;
typedef int GLint;
typedef int GLsizei;
typedef unsigned int GLbitfield;

constexpr EGLint kEglNone = 0x3038;
constexpr EGLint kEglWidth = 0x3057;
constexpr EGLint kEglHeight = 0x3056;
constexpr EGLint kEglExtensions = 0x3055;
constexpr EGLint kEglLinuxDmaBuf = 0x3270;
constexpr EGLint kEglFourcc = 0x3271;
constexpr EGLint kEglPlaneFd[4] = {0x3272, 0x3275, 0x3278, 0x3440};
constexpr EGLint kEglPlaneOffset[4] = {0x3273, 0x3276, 0x3279, 0x3441};
constexpr EGLint kEglPlanePitch[4] = {0x3274, 0x3277, 0x327A, 0x3442};
constexpr EGLint kEglPlaneModLo[4] = {0x3443, 0x3445, 0x3447, 0x3449};
constexpr EGLint kEglPlaneModHi[4] = {0x3444, 0x3446, 0x3448, 0x344A};
constexpr EGLenum kEglPlatformGbm = 0x31D7;
constexpr EGLenum kEglOpenGlEsApi = 0x30A0;
constexpr EGLint kEglContextMajor = 0x3098;
constexpr EGLint kEglRenderableType = 0x3040;
constexpr EGLint kEglEs3Bit = 0x40;
constexpr EGLint kEglSurfaceType = 0x3033;
constexpr EGLenum kEglSyncNativeFence = 0x3144;      // EGL_SYNC_NATIVE_FENCE_ANDROID
constexpr EGLint kEglSyncNativeFenceFd = 0x3145;     // EGL_SYNC_NATIVE_FENCE_FD_ANDROID
constexpr EGLint kEglNoNativeFenceFd = -1;           // EGL_NO_NATIVE_FENCE_FD_ANDROID

constexpr GLenum kGlTexture2D = 0x0DE1;
constexpr GLenum kGlReadFb = 0x8CA8;
constexpr GLenum kGlDrawFb = 0x8CA9;
constexpr GLenum kGlColor0 = 0x8CE0;
constexpr GLenum kGlRenderbuffer = 0x8D41;
constexpr GLenum kGlFbComplete = 0x8CD5;
constexpr GLbitfield kGlColorBit = 0x4000;
constexpr GLenum kGlNearest = 0x2600;
constexpr GLenum kGlMinFilter = 0x2801;
constexpr GLenum kGlMagFilter = 0x2800;

constexpr uint64_t kModLinear = 0;
constexpr uint64_t kModInvalid = 0x00ffffffffffffffULL;
constexpr uint32_t kGbmUseRendering = 1 << 2;
constexpr uint32_t kGbmUseLinear = 1 << 4;

struct gbm_device;
struct gbm_bo;

struct Gpu {
  void* libEgl = nullptr;
  void* libGles = nullptr;
  void* libGbm = nullptr;
  int drmFd = -1;
  gbm_device* gbm = nullptr;
  EGLDisplay dpy = nullptr;
  EGLContext ctx = nullptr;
  bool modifiers = false;
  GLuint readFbo = 0, drawFbo = 0;

  // EGL
  void* (*eglGetProcAddress)(const char*);
  EGLDisplay (*eglGetPlatformDisplayEXT)(EGLenum, void*, const EGLint*);
  EGLBoolean (*eglInitialize)(EGLDisplay, EGLint*, EGLint*);
  EGLBoolean (*eglTerminate)(EGLDisplay);
  const char* (*eglQueryString)(EGLDisplay, EGLint);
  EGLBoolean (*eglBindAPI)(EGLenum);
  EGLBoolean (*eglChooseConfig)(EGLDisplay, const EGLint*, EGLConfig*, EGLint,
                                EGLint*);
  EGLContext (*eglCreateContext)(EGLDisplay, EGLConfig, EGLContext,
                                 const EGLint*);
  EGLBoolean (*eglMakeCurrent)(EGLDisplay, EGLSurface, EGLSurface, EGLContext);
  EGLImage (*eglCreateImageKHR)(EGLDisplay, EGLContext, EGLenum, void*,
                                const EGLint*);
  EGLBoolean (*eglDestroyImageKHR)(EGLDisplay, EGLImage);
  EGLint (*eglGetError)();
  // EGL_KHR_fence_sync + EGL_ANDROID_native_fence_sync (optional)
  EGLSync (*eglCreateSyncKHR)(EGLDisplay, EGLenum, const EGLint*) = nullptr;
  EGLBoolean (*eglDestroySyncKHR)(EGLDisplay, EGLSync) = nullptr;
  EGLint (*eglDupNativeFenceFDANDROID)(EGLDisplay, EGLSync) = nullptr;
  bool fences = false;
  // GLES
  void (*glGenTextures)(GLsizei, GLuint*);
  void (*glDeleteTextures)(GLsizei, const GLuint*);
  void (*glBindTexture)(GLenum, GLuint);
  void (*glTexParameteri)(GLenum, GLenum, GLint);
  void (*glEGLImageTargetTexture2DOES)(GLenum, void*);
  void (*glGenRenderbuffers)(GLsizei, GLuint*);
  void (*glDeleteRenderbuffers)(GLsizei, const GLuint*);
  void (*glBindRenderbuffer)(GLenum, GLuint);
  void (*glEGLImageTargetRenderbufferStorageOES)(GLenum, void*);
  void (*glGenFramebuffers)(GLsizei, GLuint*);
  void (*glBindFramebuffer)(GLenum, GLuint);
  void (*glFramebufferTexture2D)(GLenum, GLenum, GLenum, GLuint, GLint);
  void (*glFramebufferRenderbuffer)(GLenum, GLenum, GLenum, GLuint);
  GLenum (*glCheckFramebufferStatus)(GLenum);
  void (*glBlitFramebuffer)(GLint, GLint, GLint, GLint, GLint, GLint, GLint,
                            GLint, GLbitfield, GLenum);
  void (*glFinish)();
  void (*glFlush)();
  GLenum (*glGetError)();
  // GBM
  gbm_device* (*gbm_create_device)(int);
  void (*gbm_device_destroy)(gbm_device*);
  gbm_bo* (*gbm_bo_create)(gbm_device*, uint32_t, uint32_t, uint32_t,
                           uint32_t);
  gbm_bo* (*gbm_bo_create_with_modifiers)(gbm_device*, uint32_t, uint32_t,
                                          uint32_t, const uint64_t*, unsigned);
  void (*gbm_bo_destroy)(gbm_bo*);
  int (*gbm_bo_get_plane_count)(gbm_bo*);
  int (*gbm_bo_get_fd_for_plane)(gbm_bo*, int);
  uint32_t (*gbm_bo_get_stride_for_plane)(gbm_bo*, int);
  uint32_t (*gbm_bo_get_offset)(gbm_bo*, int);
  uint64_t (*gbm_bo_get_modifier)(gbm_bo*);
};

Gpu gGpu;
bool gGpuOk = false;

template <typename F>
bool Sym(void* aLib, F& aOut, const char* aName) {
  aOut = reinterpret_cast<F>(dlsym(aLib, aName));
  return aOut != nullptr;
}

template <typename F>
bool GlSym(F& aOut, const char* aName) {
  aOut = reinterpret_cast<F>(gGpu.eglGetProcAddress(aName));
  if (!aOut && gGpu.libGles) aOut = reinterpret_cast<F>(dlsym(gGpu.libGles, aName));
  return aOut != nullptr;
}

bool HasExt(const char* aList, const char* aName) {
  if (!aList) return false;
  size_t n = strlen(aName);
  for (const char* p = aList; (p = strstr(p, aName)); p += n) {
    if ((p == aList || p[-1] == ' ') && (p[n] == ' ' || p[n] == 0)) return true;
  }
  return false;
}

// Imports dmabuf planes as an EGLImage.
EGLImage ImportImage(int aW, int aH, uint32_t aFourcc, uint64_t aModifier,
                     int aPlanes, const int* aFds, const uint32_t* aStrides,
                     const uint64_t* aOffsets) {
  EGLint attrs[64];
  int n = 0;
  attrs[n++] = kEglWidth;
  attrs[n++] = aW;
  attrs[n++] = kEglHeight;
  attrs[n++] = aH;
  attrs[n++] = kEglFourcc;
  attrs[n++] = EGLint(aFourcc);
  for (int i = 0; i < aPlanes && i < 4; ++i) {
    attrs[n++] = kEglPlaneFd[i];
    attrs[n++] = aFds[i];
    attrs[n++] = kEglPlaneOffset[i];
    attrs[n++] = EGLint(aOffsets[i]);
    attrs[n++] = kEglPlanePitch[i];
    attrs[n++] = EGLint(aStrides[i]);
    if (gGpu.modifiers && aModifier != kModInvalid) {
      attrs[n++] = kEglPlaneModLo[i];
      attrs[n++] = EGLint(aModifier & 0xffffffff);
      attrs[n++] = kEglPlaneModHi[i];
      attrs[n++] = EGLint(aModifier >> 32);
    }
  }
  attrs[n++] = kEglNone;
  EGLImage img = gGpu.eglCreateImageKHR(gGpu.dpy, nullptr, kEglLinuxDmaBuf,
                                        nullptr, attrs);
  if (!img) {
    Log(0, "eglCreateImage(dmabuf %dx%d fourcc %08x mod %016llx) failed: 0x%x",
        aW, aH, aFourcc, (unsigned long long)aModifier, gGpu.eglGetError());
  }
  return img;
}

// Source images, keyed by the dmabuf's inode: CEF recycles a small pool.
struct SrcImage {
  dev_t dev;
  ino_t ino;
  int w, h;
  uint64_t modifier;
  EGLImage image;
  GLuint tex;
  uint64_t lastUse;
};
std::vector<SrcImage> gSrcCache;
uint64_t gUseCounter = 0;

void DropSrcImage(SrcImage& aImg) {
  gGpu.glDeleteTextures(1, &aImg.tex);
  gGpu.eglDestroyImageKHR(gGpu.dpy, aImg.image);
}

GLuint SourceTexture(const DmabufSource& aSrc) {
  struct stat st;
  if (fstat(aSrc.fds[0], &st) != 0) return 0;
  ++gUseCounter;
  for (SrcImage& c : gSrcCache) {
    if (c.dev == st.st_dev && c.ino == st.st_ino && c.w == aSrc.width &&
        c.h == aSrc.height && c.modifier == aSrc.modifier) {
      c.lastUse = gUseCounter;
      return c.tex;
    }
  }
  EGLImage img =
      ImportImage(aSrc.width, aSrc.height, aSrc.fourcc, aSrc.modifier,
                  aSrc.planeCount, aSrc.fds, aSrc.strides, aSrc.offsets);
  if (!img) return 0;
  GLuint tex = 0;
  gGpu.glGenTextures(1, &tex);
  gGpu.glBindTexture(kGlTexture2D, tex);
  gGpu.glTexParameteri(kGlTexture2D, kGlMinFilter, kGlNearest);
  gGpu.glTexParameteri(kGlTexture2D, kGlMagFilter, kGlNearest);
  gGpu.glEGLImageTargetTexture2DOES(kGlTexture2D, img);
  if (gSrcCache.size() >= 8) {
    auto oldest = std::min_element(
        gSrcCache.begin(), gSrcCache.end(),
        [](const SrcImage& a, const SrcImage& b) { return a.lastUse < b.lastUse; });
    DropSrcImage(*oldest);
    gSrcCache.erase(oldest);
  }
  gSrcCache.push_back(SrcImage{st.st_dev, st.st_ino, aSrc.width, aSrc.height,
                               aSrc.modifier, img, tex, gUseCounter});
  return tex;
}

bool GpuInitImpl() {
  if (getenv("DHYANA_CEF_DISABLE_SHARED")) {
    Log(0, "shared textures disabled by DHYANA_CEF_DISABLE_SHARED");
    return false;
  }
  Gpu& g = gGpu;
  g.libEgl = dlopen("libEGL.so.1", RTLD_NOW | RTLD_LOCAL);
  g.libGbm = dlopen("libgbm.so.1", RTLD_NOW | RTLD_LOCAL);
  g.libGles = dlopen("libGLESv2.so.2", RTLD_NOW | RTLD_LOCAL);
  if (!g.libEgl || !g.libGbm) {
    Log(0, "shared textures off: libEGL.so.1 or libgbm.so.1 not found");
    return false;
  }
  bool ok = Sym(g.libEgl, g.eglGetProcAddress, "eglGetProcAddress") &&
            Sym(g.libEgl, g.eglInitialize, "eglInitialize") &&
            Sym(g.libEgl, g.eglTerminate, "eglTerminate") &&
            Sym(g.libEgl, g.eglQueryString, "eglQueryString") &&
            Sym(g.libEgl, g.eglBindAPI, "eglBindAPI") &&
            Sym(g.libEgl, g.eglChooseConfig, "eglChooseConfig") &&
            Sym(g.libEgl, g.eglCreateContext, "eglCreateContext") &&
            Sym(g.libEgl, g.eglMakeCurrent, "eglMakeCurrent") &&
            Sym(g.libEgl, g.eglGetError, "eglGetError") &&
            Sym(g.libGbm, g.gbm_create_device, "gbm_create_device") &&
            Sym(g.libGbm, g.gbm_device_destroy, "gbm_device_destroy") &&
            Sym(g.libGbm, g.gbm_bo_create, "gbm_bo_create") &&
            Sym(g.libGbm, g.gbm_bo_destroy, "gbm_bo_destroy") &&
            Sym(g.libGbm, g.gbm_bo_get_plane_count, "gbm_bo_get_plane_count") &&
            Sym(g.libGbm, g.gbm_bo_get_fd_for_plane, "gbm_bo_get_fd_for_plane") &&
            Sym(g.libGbm, g.gbm_bo_get_stride_for_plane,
                "gbm_bo_get_stride_for_plane") &&
            Sym(g.libGbm, g.gbm_bo_get_offset, "gbm_bo_get_offset") &&
            Sym(g.libGbm, g.gbm_bo_get_modifier, "gbm_bo_get_modifier");
  Sym(g.libGbm, g.gbm_bo_create_with_modifiers, "gbm_bo_create_with_modifiers");
  if (!ok) {
    Log(0, "shared textures off: EGL/GBM symbols missing");
    return false;
  }
  g.eglGetPlatformDisplayEXT =
      reinterpret_cast<decltype(g.eglGetPlatformDisplayEXT)>(
          g.eglGetProcAddress("eglGetPlatformDisplayEXT"));
  g.eglCreateImageKHR = reinterpret_cast<decltype(g.eglCreateImageKHR)>(
      g.eglGetProcAddress("eglCreateImageKHR"));
  g.eglDestroyImageKHR = reinterpret_cast<decltype(g.eglDestroyImageKHR)>(
      g.eglGetProcAddress("eglDestroyImageKHR"));
  if (!g.eglGetPlatformDisplayEXT || !g.eglCreateImageKHR ||
      !g.eglDestroyImageKHR) {
    Log(0, "shared textures off: EGL image extensions missing");
    return false;
  }

  const char* node = getenv("DHYANA_CEF_RENDER_NODE");
  char path[64];
  for (int i = 128; i < 136 && !g.gbm; ++i) {
    if (node) {
      snprintf(path, sizeof path, "%s", node);
    } else {
      snprintf(path, sizeof path, "/dev/dri/renderD%d", i);
    }
    g.drmFd = open(path, O_RDWR | O_CLOEXEC);
    if (g.drmFd >= 0) {
      g.gbm = g.gbm_create_device(g.drmFd);
      if (!g.gbm) {
        close(g.drmFd);
        g.drmFd = -1;
      }
    }
    if (node) break;
  }
  if (!g.gbm) {
    Log(0, "shared textures off: no usable DRM render node");
    return false;
  }
  g.dpy = g.eglGetPlatformDisplayEXT(kEglPlatformGbm, g.gbm, nullptr);
  EGLint major = 0, minor = 0;
  if (!g.dpy || !g.eglInitialize(g.dpy, &major, &minor)) {
    Log(0, "shared textures off: eglInitialize on %s failed", path);
    return false;
  }
  const char* exts = g.eglQueryString(g.dpy, kEglExtensions);
  if (!HasExt(exts, "EGL_EXT_image_dma_buf_import") ||
      !HasExt(exts, "EGL_KHR_surfaceless_context")) {
    Log(0, "shared textures off: EGL lacks dma_buf import or surfaceless");
    return false;
  }
  g.modifiers = HasExt(exts, "EGL_EXT_image_dma_buf_import_modifiers");
  g.eglBindAPI(kEglOpenGlEsApi);
  EGLint cfgAttrs[] = {kEglRenderableType, kEglEs3Bit, kEglSurfaceType, 0,
                       kEglNone};
  EGLConfig cfg = nullptr;
  EGLint ncfg = 0;
  bool noConfig = HasExt(exts, "EGL_KHR_no_config_context") ||
                  HasExt(exts, "EGL_MESA_configless_context");
  if (!noConfig &&
      (!g.eglChooseConfig(g.dpy, cfgAttrs, &cfg, 1, &ncfg) || ncfg < 1)) {
    Log(0, "shared textures off: no GLES3 EGL config");
    return false;
  }
  EGLint ctxAttrs[] = {kEglContextMajor, 3, kEglNone};
  g.ctx = g.eglCreateContext(g.dpy, noConfig ? nullptr : cfg, nullptr, ctxAttrs);
  if (!g.ctx || !g.eglMakeCurrent(g.dpy, nullptr, nullptr, g.ctx)) {
    Log(0, "shared textures off: GLES3 context failed: 0x%x", g.eglGetError());
    return false;
  }
  ok = GlSym(g.glGenTextures, "glGenTextures") &&
       GlSym(g.glDeleteTextures, "glDeleteTextures") &&
       GlSym(g.glBindTexture, "glBindTexture") &&
       GlSym(g.glTexParameteri, "glTexParameteri") &&
       GlSym(g.glEGLImageTargetTexture2DOES, "glEGLImageTargetTexture2DOES") &&
       GlSym(g.glGenRenderbuffers, "glGenRenderbuffers") &&
       GlSym(g.glDeleteRenderbuffers, "glDeleteRenderbuffers") &&
       GlSym(g.glBindRenderbuffer, "glBindRenderbuffer") &&
       GlSym(g.glEGLImageTargetRenderbufferStorageOES,
             "glEGLImageTargetRenderbufferStorageOES") &&
       GlSym(g.glGenFramebuffers, "glGenFramebuffers") &&
       GlSym(g.glBindFramebuffer, "glBindFramebuffer") &&
       GlSym(g.glFramebufferTexture2D, "glFramebufferTexture2D") &&
       GlSym(g.glFramebufferRenderbuffer, "glFramebufferRenderbuffer") &&
       GlSym(g.glCheckFramebufferStatus, "glCheckFramebufferStatus") &&
       GlSym(g.glBlitFramebuffer, "glBlitFramebuffer") &&
       GlSym(g.glFinish, "glFinish") && GlSym(g.glGetError, "glGetError");
  if (!ok) {
    Log(0, "shared textures off: GLES functions missing");
    return false;
  }
  if (HasExt(exts, "EGL_KHR_fence_sync") &&
      HasExt(exts, "EGL_ANDROID_native_fence_sync") &&
      GlSym(g.glFlush, "glFlush") &&
      !getenv("DHYANA_CEF_NO_FENCES")) {
    g.eglCreateSyncKHR = reinterpret_cast<decltype(g.eglCreateSyncKHR)>(
        g.eglGetProcAddress("eglCreateSyncKHR"));
    g.eglDestroySyncKHR = reinterpret_cast<decltype(g.eglDestroySyncKHR)>(
        g.eglGetProcAddress("eglDestroySyncKHR"));
    g.eglDupNativeFenceFDANDROID =
        reinterpret_cast<decltype(g.eglDupNativeFenceFDANDROID)>(
            g.eglGetProcAddress("eglDupNativeFenceFDANDROID"));
    g.fences = g.eglCreateSyncKHR && g.eglDestroySyncKHR &&
               g.eglDupNativeFenceFDANDROID;
  }
  g.glGenFramebuffers(1, &g.readFbo);
  g.glGenFramebuffers(1, &g.drawFbo);
  Log(1, "GPU copy path ready on %s (EGL %d.%d, modifiers %d, fences %d)", path,
      major, minor, g.modifiers, g.fences);
  return true;
}

// After the blit: a sync_file fd that signals when it is done, or -1 (then
// the caller has to glFinish). The flush submits the blit before CEF gets its
// buffer back; the kernel's implicit sync on that dmabuf orders CEF's next
// write after our read.
int BlitFence() {
  Gpu& g = gGpu;
  if (!g.fences || !(gConfig.geckoFlags & DHYANA_GECKO_FRAME_FENCES)) return -1;
  EGLint attrs[] = {kEglSyncNativeFenceFd, kEglNoNativeFenceFd, kEglNone};
  EGLSync sync = g.eglCreateSyncKHR(g.dpy, kEglSyncNativeFence, attrs);
  if (!sync) return -1;
  g.glFlush();
  int fd = g.eglDupNativeFenceFDANDROID(g.dpy, sync);
  g.eglDestroySyncKHR(g.dpy, sync);
  return fd >= 0 ? fd : -1;
}

}  // namespace

bool GpuInit() {
  gGpuOk = GpuInitImpl();
  return gGpuOk;
}

bool GpuAvailable() { return gGpuOk; }

struct DmabufLayer::Slot {
  gbm_bo* bo = nullptr;
  int planeCount = 0;
  int fds[4] = {-1, -1, -1, -1};
  uint32_t strides[4] = {};
  uint64_t offsets[4] = {};
  uint64_t modifier = 0;
  EGLImage image = nullptr;
  GLuint rb = 0;
  bool busy = false;

  ~Slot() {
    if (rb) gGpu.glDeleteRenderbuffers(1, &rb);
    if (image) gGpu.eglDestroyImageKHR(gGpu.dpy, image);
    for (int& fd : fds) {
      if (fd >= 0) close(fd);
    }
    if (bo) gGpu.gbm_bo_destroy(bo);
  }
};

void DmabufLayer::Release() {
  for (Slot* s : mSlots) delete s;
  mSlots.clear();
  mW = mH = 0;
  mNeedsRepaint = false;
  mPending.Clear();
}

bool DmabufLayer::Setup(const DmabufSource& aSrc) {
  Release();
  ++mGeneration;
  for (uint32_t i = 0; i < DHYANA_DMABUF_RING; ++i) {
    Slot* s = new Slot();
    mSlots.push_back(s);
    // DHYANA_CEF_DMABUF_LINEAR=1: a linear ring (CPU-readable, for tests and
    // for consumers that can't import CEF's tiling).
    static const bool sLinear = getenv("DHYANA_CEF_DMABUF_LINEAR") != nullptr;
    if (!sLinear && gGpu.gbm_bo_create_with_modifiers &&
        aSrc.modifier != kModInvalid) {
      s->bo = gGpu.gbm_bo_create_with_modifiers(gGpu.gbm, aSrc.width,
                                                aSrc.height, aSrc.fourcc,
                                                &aSrc.modifier, 1);
    }
    if (!s->bo) {
      s->bo = gGpu.gbm_bo_create(gGpu.gbm, aSrc.width, aSrc.height, aSrc.fourcc,
                                 kGbmUseRendering | kGbmUseLinear);
    }
    if (!s->bo) {
      Log(0, "gbm_bo_create %dx%d failed", aSrc.width, aSrc.height);
      Release();
      return false;
    }
    s->modifier = gGpu.gbm_bo_get_modifier(s->bo);
    s->planeCount = std::min(gGpu.gbm_bo_get_plane_count(s->bo), 4);
    for (int p = 0; p < s->planeCount; ++p) {
      s->fds[p] = gGpu.gbm_bo_get_fd_for_plane(s->bo, p);
      s->strides[p] = gGpu.gbm_bo_get_stride_for_plane(s->bo, p);
      s->offsets[p] = gGpu.gbm_bo_get_offset(s->bo, p);
    }
    s->image = ImportImage(aSrc.width, aSrc.height, aSrc.fourcc, s->modifier,
                           s->planeCount, s->fds, s->strides, s->offsets);
    if (!s->image) {
      Release();
      return false;
    }
    gGpu.glGenRenderbuffers(1, &s->rb);
    gGpu.glBindRenderbuffer(kGlRenderbuffer, s->rb);
    gGpu.glEGLImageTargetRenderbufferStorageOES(kGlRenderbuffer, s->image);
  }
  mW = aSrc.width;
  mH = aSrc.height;
  mFourcc = aSrc.fourcc;
  mSrcModifier = aSrc.modifier;
  mNextSlot = 0;
  mPending.AddAll(mW, mH);
  for (uint32_t i = 0; i < mSlots.size(); ++i) {
    Slot* s = mSlots[i];
    DhyanaFrameDmabufSetup d{};
    d.layer = mLayer;
    d.generation = mGeneration;
    d.slot = i;
    d.ringSize = uint32_t(mSlots.size());
    d.width = uint32_t(mW);
    d.height = uint32_t(mH);
    d.fourcc = mFourcc;
    d.modifier = s->modifier;
    d.planeCount = uint32_t(s->planeCount);
    std::vector<int> fds;
    for (int p = 0; p < s->planeCount; ++p) {
      d.planes[p].stride = s->strides[p];
      d.planes[p].offset = uint32_t(s->offsets[p]);
      fds.push_back(fcntl(s->fds[p], F_DUPFD_CLOEXEC, 0));
    }
    Msg(DHYANA_MSG_FRAME_DMABUF_SETUP, mViewId).Struct(d).Send(std::move(fds));
  }
  Log(1, "view %u layer %u: dmabuf generation %u, %dx%d mod %016llx", mViewId,
      mLayer, mGeneration, mW, mH, (unsigned long long)mSlots[0]->modifier);
  return true;
}

void DmabufLayer::Paint(const DmabufSource& aSrc,
                        const std::vector<IRect>& aDirty) {
  if (!gGpuOk || aSrc.width <= 0 || aSrc.height <= 0 || aSrc.planeCount < 1) {
    return;
  }
  if (mSlots.empty() || aSrc.width != mW || aSrc.height != mH ||
      aSrc.fourcc != mFourcc || aSrc.modifier != mSrcModifier) {
    if (!Setup(aSrc)) return;
  }
  for (const IRect& r : aDirty) mPending.Add(Clip(r, mW, mH));

  Slot* slot = nullptr;
  uint32_t index = 0;
  for (uint32_t k = 0; k < mSlots.size(); ++k) {
    uint32_t i = (mNextSlot + k) % mSlots.size();
    if (!mSlots[i]->busy) {
      slot = mSlots[i];
      index = i;
      break;
    }
  }
  if (!slot) {
    // All slots are with Gecko. CEF's buffer is gone after we return, so ask
    // for a repaint once one comes back.
    mNeedsRepaint = true;
    ++mFramesDropped;
    return;
  }
  GLuint tex = SourceTexture(aSrc);
  if (!tex) return;
  // Each slot has a full copy, so blit the whole frame (cheap on the GPU).
  gGpu.glBindFramebuffer(kGlReadFb, gGpu.readFbo);
  gGpu.glFramebufferTexture2D(kGlReadFb, kGlColor0, kGlTexture2D, tex, 0);
  gGpu.glBindFramebuffer(kGlDrawFb, gGpu.drawFbo);
  gGpu.glFramebufferRenderbuffer(kGlDrawFb, kGlColor0, kGlRenderbuffer, slot->rb);
  if (gGpu.glCheckFramebufferStatus(kGlReadFb) != kGlFbComplete ||
      gGpu.glCheckFramebufferStatus(kGlDrawFb) != kGlFbComplete) {
    Log(0, "dmabuf blit: framebuffer incomplete");
    return;
  }
  gGpu.glBlitFramebuffer(0, 0, mW, mH, 0, 0, mW, mH, kGlColorBit, kGlNearest);
  // CEF reuses its buffer as soon as we return, and Gecko may read ours at
  // once: either Gecko gets a fence for the copy, or we wait for it here.
  int fence = BlitFence();
  if (fence < 0) gGpu.glFinish();

  slot->busy = true;
  mNextSlot = (index + 1) % mSlots.size();
  Msg msg(DHYANA_MSG_FRAME_DMABUF, mViewId);
  DhyanaFrameDmabuf f{};
  f.layer = mLayer;
  f.generation = mGeneration;
  f.slot = index;
  AppendDamage(msg, f, mPending);
  mPending.Clear();
  ++mFramesSent;
  if (fence >= 0) {
    ++mFencesSent;
    msg.Send({fence});
  } else {
    msg.Send();
  }
}

bool DmabufLayer::Ack(uint32_t aGeneration, uint32_t aSlot) {
  if (aGeneration != mGeneration || aSlot >= mSlots.size()) return false;
  mSlots[aSlot]->busy = false;
  if (mNeedsRepaint) {
    mNeedsRepaint = false;
    return true;
  }
  return false;
}

}  // namespace dhyana
