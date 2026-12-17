/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// C ABI between libxul (ZenCefRuntime) and libdhanyacef.so (shim/). Plain C
// so neither side depends on the other's C++ ABI, STL or allocator. Bump
// DHANYA_CEF_SHIM_ABI on any change; ZenCefRuntime refuses a mismatched shim.

#ifndef DhanyaCefShim_h
#define DhanyaCefShim_h

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define DHANYA_CEF_SHIM_ABI 2

// Called by CEF on any thread (OnScheduleMessagePumpWork). Must not block;
// the host posts CefDoMessageLoopWork to its main thread after aDelayMs.
typedef void (*DhanyaCefScheduleWorkFn)(int64_t aDelayMs, void* aClosure);

typedef struct DhanyaCefInitParams {
  uint32_t struct_size;  // sizeof(DhanyaCefInitParams)
  // UTF-8, absolute paths.
  const char* helper_path;      // browser_subprocess_path
  const char* resources_dir;    // *.pak, icudtl.dat
  const char* locales_dir;      // locales/*.pak
  const char* root_cache_path;  // <profile>/engines/blink
  const char* log_file;         // CEF's own log
  const char* locale;           // e.g. "en-US"; may be null
  // Chromium's --ozone-platform for its browser process: "x11" (needed for
  // OnAcceleratedPaint dmabuf frames, also under XWayland), "headless" (no
  // display; OnPaint only), or null for Chromium's own choice.
  const char* ozone_platform;
  DhanyaCefScheduleWorkFn schedule_work;
  void* schedule_closure;
} DhanyaCefInitParams;

// Function table, resolved with dlsym("DhanyaCef_GetApi").
typedef struct DhanyaCefApi {
  uint32_t abi;  // DHANYA_CEF_SHIM_ABI
  // CEF and Chromium version the shim was built against (CEF_VERSION from
  // the distribution's cef_version.h).
  const char* (*version)(void);
  // CefInitialize. Returns 1 on success. Main thread only, at most once per
  // process: CEF cannot be initialized again after shutdown.
  int (*initialize)(const DhanyaCefInitParams* aParams);
  // CefDoMessageLoopWork. Main thread only.
  void (*do_work)(void);
  // CefShutdown. Main thread only, after a successful initialize.
  void (*shutdown)(void);
} DhanyaCefApi;

typedef const DhanyaCefApi* (*DhanyaCefGetApiFn)(void);

#define DHANYA_CEF_GET_API_SYMBOL "DhanyaCef_GetApi"

#ifdef __cplusplus
}
#endif

#endif  // DhanyaCefShim_h
