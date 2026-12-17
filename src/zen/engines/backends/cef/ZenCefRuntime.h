/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_ZenCefRuntime_h
#define mozilla_zen_ZenCefRuntime_h

#include "nsError.h"
#include "nsIFile.h"
#include "nsCOMPtr.h"
#include "nsStringFwd.h"

struct DhanyaCefApi;
class nsITimer;


namespace mozilla::zen {

// The process-wide CEF runtime, started lazily by the first Blink tab.
//
// Parent process and main thread only. CEF runs on Gecko's main thread with
// an external message pump: CEF asks for work through
// OnScheduleMessagePumpWork, and we post CefDoMessageLoopWork to the main
// thread after the requested delay. Nothing here blocks the main thread.
//
// CEF cannot be initialized twice in one process, so after Shutdown()
// EnsureStarted() fails with NS_ERROR_NOT_AVAILABLE. That rules out the
// spec's "stop the engine after the last tab closes, restart later" within a
// session; a grace-period stop has to stay stopped until restart.
class ZenCefRuntime final {
 public:
  // True if the CEF files are installed (dist/bin/engines/blink/). Cheap; does
  // not load anything.
  static bool IsAvailable();

  // False when libcef cannot share this process's allocator: currently any
  // build with mozjemalloc (MOZ_MEMORY), i.e. every normal Dhanya build.
  // EnsureStarted() then fails with NS_ERROR_NOT_AVAILABLE. See PACKAGING.md.
  static bool CanRunInProcess();

  // Loads libdhanyacef.so and calls CefInitialize. No-op if already started.
  // aRootCachePath overrides <profile>/engines/blink (for tests).
  static nsresult EnsureStarted(nsIFile* aRootCachePath = nullptr);

  static bool IsStarted();

  // Whether CEF will run on Ozone X11 and can deliver dmabuf frames through
  // OnAcceleratedPaint (shared_texture_enabled). False when there's no
  // DISPLAY (Wayland without XWayland) or Gecko is headless: the backend
  // must then use OnPaint. Valid before EnsureStarted().
  static bool SupportsSharedTexture();

  // CefShutdown. Also runs automatically at xpcom-shutdown. Final for this
  // process.
  static void Shutdown();

  // CEF/Chromium version of the loaded shim, or empty if not started.
  static void GetVersion(nsACString& aVersion);

  // Directory holding libcef.so, the shim, the helper and CEF's resources.
  static nsresult GetEngineDir(nsIFile** aDir);

 private:
  enum class State { NotStarted, Started, ShutDown, Failed };

  static void ScheduleWorkFromAnyThread(int64_t aDelayMs, void* aClosure);
  static void PostImmediateWork();
  static void OnScheduleWork(int64_t aDelayMs);
  static void DoWork();
  static void TimerFired(nsITimer* aTimer, void* aClosure);

  static State sState;
  static const DhanyaCefApi* sApi;
};

}  // namespace mozilla::zen

#endif  // mozilla_zen_ZenCefRuntime_h
