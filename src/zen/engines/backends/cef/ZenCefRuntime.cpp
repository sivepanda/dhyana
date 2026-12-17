/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "mozilla/zen/ZenCefRuntime.h"

#include <dlfcn.h>
#include <stdlib.h>

#include "DhanyaCefShim.h"
#include "gfxPlatform.h"
#include "mozilla/Atomics.h"
#include "mozilla/Logging.h"
#include "mozilla/Services.h"
#include "mozilla/StaticPtr.h"
#include "mozilla/TimeStamp.h"
#include "mozilla/intl/LocaleService.h"
#include "nsAppDirectoryServiceDefs.h"
#include "nsDirectoryServiceDefs.h"
#include "nsDirectoryServiceUtils.h"
#include "nsIObserver.h"
#include "nsIObserverService.h"
#include "nsITimer.h"
#include "nsString.h"
#include "nsThreadUtils.h"
#include "nsXPCOM.h"
#include "nsXULAppAPI.h"

namespace mozilla::zen {

static LazyLogModule gZenCefLog("ZenCef");
#define CEF_LOG(...) MOZ_LOG(gZenCefLog, LogLevel::Info, (__VA_ARGS__))
#define CEF_WARN(...) MOZ_LOG(gZenCefLog, LogLevel::Warning, (__VA_ARGS__))

// CEF recommends calling CefDoMessageLoopWork at least this often even when
// it has not asked for work, so nothing starves (cefclient uses 1000/30 ms).
static constexpr int64_t kMaxPumpDelayMs = 1000 / 30;
// A single CefDoMessageLoopWork call longer than this is logged (ZenCef:2).
static constexpr double kSlowWorkMs = 5.0;

#define CEF_TRY(expr)                    \
  do {                                   \
    nsresult rv_ = (expr);               \
    if (NS_WARN_IF(NS_FAILED(rv_))) {    \
      return rv_;                        \
    }                                    \
  } while (0)

ZenCefRuntime::State ZenCefRuntime::sState = ZenCefRuntime::State::NotStarted;
const DhanyaCefApi* ZenCefRuntime::sApi = nullptr;

static StaticRefPtr<nsITimer> sPumpTimer;
static bool sTimerArmed = false;
static TimeStamp sTimerDue;
static bool sInWork = false;
static bool sReentrantSchedule = false;
// At most one "work now" runnable queued on the main thread at a time. CEF
// asks for immediate work very often and from many threads.
static Atomic<bool> sImmediatePending(false);
static uint64_t sSlowWorkCount = 0;
static double sSlowWorkMaxMs = 0;
// Libraries stay loaded for the life of the process; unloading libcef is not
// supported.
static void* sLibCef = nullptr;
static void* sLibShim = nullptr;

namespace {

class ShutdownObserver final : public nsIObserver {
 public:
  NS_DECL_ISUPPORTS

  NS_IMETHOD Observe(nsISupports*, const char* aTopic,
                     const char16_t*) override {
    if (!strcmp(aTopic, NS_XPCOM_SHUTDOWN_OBSERVER_ID)) {
      ZenCefRuntime::Shutdown();
      if (nsCOMPtr<nsIObserverService> obs = services::GetObserverService()) {
        obs->RemoveObserver(this, NS_XPCOM_SHUTDOWN_OBSERVER_ID);
      }
    }
    return NS_OK;
  }

 private:
  ~ShutdownObserver() = default;
};

NS_IMPL_ISUPPORTS(ShutdownObserver, nsIObserver)

nsCString NativePath(nsIFile* aFile) {
  nsAutoCString path;
  aFile->GetNativePath(path);
  return std::move(path);
}

}  // namespace

nsresult ZenCefRuntime::GetEngineDir(nsIFile** aDir) {
  nsCOMPtr<nsIFile> dir;
  nsresult rv = NS_GetSpecialDirectory(NS_GRE_DIR, getter_AddRefs(dir));
  NS_ENSURE_SUCCESS(rv, rv);
  CEF_TRY(dir->AppendNative("engines"_ns));
  CEF_TRY(dir->AppendNative("blink"_ns));
  dir.forget(aDir);
  return NS_OK;
}

static bool HasFile(nsIFile* aDir, const nsACString& aName) {
  nsCOMPtr<nsIFile> file;
  if (NS_FAILED(aDir->Clone(getter_AddRefs(file))) ||
      NS_FAILED(file->AppendNative(aName))) {
    return false;
  }
  bool exists = false;
  return NS_SUCCEEDED(file->Exists(&exists)) && exists;
}

bool ZenCefRuntime::IsAvailable() {
  nsCOMPtr<nsIFile> dir;
  if (NS_FAILED(GetEngineDir(getter_AddRefs(dir)))) {
    return false;
  }
  return HasFile(dir, "libcef.so"_ns) && HasFile(dir, "libdhanyacef.so"_ns) &&
         HasFile(dir, "dhanya-cef-helper"_ns);
}

bool ZenCefRuntime::CanRunInProcess() {
#ifdef MOZ_MEMORY
  // libcef sends memory it did not allocate to glibc (__libc_free, and
  // malloc_usable_size looked up with dlsym on libc.so.6), but under
  // mozjemalloc glibc functions such as realpath() return jemalloc memory.
  // CefInitialize then aborts in Chromium's fontconfig ("free(): invalid
  // size") or crashes in sqlite. Refuse instead of taking the browser down.
  // DHANYA_CEF_FORCE_INPROCESS=1 is for experiments only.
  return getenv("DHANYA_CEF_FORCE_INPROCESS") != nullptr;
#else
  return true;
#endif
}

// The spike found OnAcceleratedPaint (dmabuf frames) only works with Ozone
// X11, also when Gecko itself is on Wayland (through XWayland). Without
// DISPLAY, or with Gecko headless, CEF runs headless and only OnPaint works.
static const char* ChooseOzonePlatform() {
  if (gfxPlatform::IsHeadless() || !getenv("DISPLAY")) {
    return "headless";
  }
  return "x11";
}

bool ZenCefRuntime::SupportsSharedTexture() {
  return !strcmp(ChooseOzonePlatform(), "x11");
}

bool ZenCefRuntime::IsStarted() { return sState == State::Started; }

void ZenCefRuntime::GetVersion(nsACString& aVersion) {
  aVersion.Truncate();
  if (sApi) {
    aVersion.Assign(sApi->version());
  }
}

nsresult ZenCefRuntime::EnsureStarted(nsIFile* aRootCachePath) {
  MOZ_RELEASE_ASSERT(NS_IsMainThread());
  if (!XRE_IsParentProcess()) {
    return NS_ERROR_NOT_AVAILABLE;
  }
  switch (sState) {
    case State::Started:
      return NS_OK;
    case State::ShutDown:
    case State::Failed:
      // CEF can only be initialized once per process.
      return NS_ERROR_NOT_AVAILABLE;
    case State::NotStarted:
      break;
  }
  if (!CanRunInProcess()) {
    CEF_LOG("CEF cannot run in a mozjemalloc process (see CanRunInProcess)");
    return NS_ERROR_NOT_AVAILABLE;
  }
  // Any early return below leaves the runtime failed for this process.
  sState = State::Failed;

  nsCOMPtr<nsIFile> engineDir;
  CEF_TRY(GetEngineDir(getter_AddRefs(engineDir)));
  if (!IsAvailable()) {
    CEF_LOG("CEF runtime not installed in %s", NativePath(engineDir).get());
    return NS_ERROR_FILE_NOT_FOUND;
  }

  nsCOMPtr<nsIFile> cacheRoot;
  if (aRootCachePath) {
    CEF_TRY(aRootCachePath->Clone(getter_AddRefs(cacheRoot)));
  } else {
    CEF_TRY(NS_GetSpecialDirectory(NS_APP_USER_PROFILE_50_DIR,
                                   getter_AddRefs(cacheRoot)));
    CEF_TRY(cacheRoot->AppendNative("engines"_ns));
    CEF_TRY(cacheRoot->AppendNative("blink"_ns));
  }
  nsresult rv = cacheRoot->Create(nsIFile::DIRECTORY_TYPE, 0700);
  if (NS_FAILED(rv) && rv != NS_ERROR_FILE_ALREADY_EXISTS) {
    return rv;
  }

  nsCString dir = NativePath(engineDir);
  // libcef first, by full path: the shim's DT_NEEDED on libcef.so then
  // resolves to the already loaded copy without any rpath or LD_LIBRARY_PATH.
  nsCString libcefPath = dir + "/libcef.so"_ns;
  sLibCef = dlopen(libcefPath.get(), RTLD_NOW | RTLD_LOCAL);
  if (!sLibCef) {
    CEF_LOG("dlopen(%s) failed: %s", libcefPath.get(), dlerror());
    return NS_ERROR_FAILURE;
  }
  nsCString shimPath = dir + "/libdhanyacef.so"_ns;
  sLibShim = dlopen(shimPath.get(), RTLD_NOW | RTLD_LOCAL);
  if (!sLibShim) {
    CEF_LOG("dlopen(%s) failed: %s", shimPath.get(), dlerror());
    return NS_ERROR_FAILURE;
  }
  auto getApi = reinterpret_cast<DhanyaCefGetApiFn>(
      dlsym(sLibShim, DHANYA_CEF_GET_API_SYMBOL));
  const DhanyaCefApi* api = getApi ? getApi() : nullptr;
  if (!api || api->abi != DHANYA_CEF_SHIM_ABI) {
    CEF_LOG("libdhanyacef.so ABI mismatch");
    return NS_ERROR_FAILURE;
  }

  nsCString helperPath = dir + "/dhanya-cef-helper"_ns;
  nsCString localesPath = dir + "/locales"_ns;
  nsCString cachePath = NativePath(cacheRoot);
  nsCString logPath = cachePath + "/cef.log"_ns;
  nsAutoCString locale;
  intl::LocaleService::GetInstance()->GetAppLocaleAsBCP47(locale);

  DhanyaCefInitParams params = {};
  params.struct_size = sizeof(params);
  params.helper_path = helperPath.get();
  params.resources_dir = dir.get();
  params.locales_dir = localesPath.get();
  params.root_cache_path = cachePath.get();
  params.log_file = logPath.get();
  params.locale = locale.IsEmpty() ? nullptr : locale.get();
  params.ozone_platform = ChooseOzonePlatform();
  params.schedule_work = ScheduleWorkFromAnyThread;
  params.schedule_closure = nullptr;

  // Started before CefInitialize: CEF may schedule work from inside it.
  sApi = api;
  sState = State::Started;
  if (!api->initialize(&params)) {
    CEF_LOG("CefInitialize failed (cache %s)", cachePath.get());
    sState = State::Failed;
    return NS_ERROR_FAILURE;
  }
  CEF_LOG("CEF %s started (ozone %s), cache %s", api->version(),
          params.ozone_platform, cachePath.get());

  if (nsCOMPtr<nsIObserverService> obs = services::GetObserverService()) {
    obs->AddObserver(new ShutdownObserver(), NS_XPCOM_SHUTDOWN_OBSERVER_ID,
                     false);
  }
  // Make sure the pump runs even if CEF never asks.
  OnScheduleWork(0);
  return NS_OK;
}

void ZenCefRuntime::Shutdown() {
  MOZ_RELEASE_ASSERT(NS_IsMainThread());
  if (sState != State::Started) {
    return;
  }
  sState = State::ShutDown;
  if (sPumpTimer) {
    sPumpTimer->Cancel();
    sPumpTimer = nullptr;
  }
  // CefShutdown runs the remaining CEF work itself; we must not be inside
  // CefDoMessageLoopWork here.
  MOZ_RELEASE_ASSERT(!sInWork);
  sApi->shutdown();
  CEF_LOG("CEF shut down; %llu pump calls over %.0f ms, longest %.1f ms",
          (unsigned long long)sSlowWorkCount, kSlowWorkMs, sSlowWorkMaxMs);
}

void ZenCefRuntime::PostImmediateWork() {
  if (sImmediatePending.exchange(true)) {
    return;  // One is already queued; it will do this work too.
  }
  NS_DispatchToMainThread(
      NS_NewRunnableFunction("ZenCefRuntime::WorkNow", [] {
        sImmediatePending = false;
        OnScheduleWork(0);
      }));
}

// CEF threads call this. Only post; never touch CEF or Gecko state here.
void ZenCefRuntime::ScheduleWorkFromAnyThread(int64_t aDelayMs, void*) {
  if (aDelayMs <= 0) {
    PostImmediateWork();
    return;
  }
  NS_DispatchToMainThread(NS_NewRunnableFunction(
      "ZenCefRuntime::ScheduleWork", [aDelayMs] { OnScheduleWork(aDelayMs); }));
}

void ZenCefRuntime::OnScheduleWork(int64_t aDelayMs) {
  MOZ_ASSERT(NS_IsMainThread());
  if (sState != State::Started) {
    return;
  }
  if (sInWork) {
    // Requested while CefDoMessageLoopWork was running; DoWork reschedules.
    // Never re-enter CEF.
    sReentrantSchedule = true;
    return;
  }
  if (aDelayMs <= 0) {
    DoWork();
    return;
  }
  int64_t delay = aDelayMs > kMaxPumpDelayMs ? kMaxPumpDelayMs : aDelayMs;
  TimeStamp due = TimeStamp::Now() + TimeDuration::FromMilliseconds(delay);
  if (sTimerArmed && sTimerDue <= due) {
    return;  // An earlier tick is already armed.
  }
  if (!sPumpTimer) {
    sPumpTimer = NS_NewTimer();
    if (!sPumpTimer) {
      return;
    }
  }
  sPumpTimer->Cancel();
  if (NS_SUCCEEDED(sPumpTimer->InitWithNamedFuncCallback(
          TimerFired, nullptr, static_cast<uint32_t>(delay),
          nsITimer::TYPE_ONE_SHOT, "ZenCefRuntime::Pump"_ns))) {
    sTimerArmed = true;
    sTimerDue = due;
  }
}

void ZenCefRuntime::TimerFired(nsITimer*, void*) {
  sTimerArmed = false;
  DoWork();
}

void ZenCefRuntime::DoWork() {
  MOZ_ASSERT(NS_IsMainThread());
  if (sState != State::Started || sInWork) {
    return;
  }
  sInWork = true;
  sReentrantSchedule = false;
  TimeStamp start = TimeStamp::Now();
  sApi->do_work();
  double ms = (TimeStamp::Now() - start).ToMilliseconds();
  sInWork = false;
  if (ms > kSlowWorkMs) {
    sSlowWorkCount++;
    sSlowWorkMaxMs = ms > sSlowWorkMaxMs ? ms : sSlowWorkMaxMs;
    CEF_WARN("CefDoMessageLoopWork took %.1f ms", ms);
  }

  if (sState != State::Started) {
    return;
  }
  if (sReentrantSchedule) {
    // Post instead of looping here so Gecko's own events interleave.
    PostImmediateWork();
    return;
  }
  // Fallback tick so CEF never starves (see kMaxPumpDelayMs). An earlier
  // armed tick is kept.
  OnScheduleWork(kMaxPumpDelayMs);
}

}  // namespace mozilla::zen
