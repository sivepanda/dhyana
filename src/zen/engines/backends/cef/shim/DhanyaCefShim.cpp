/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// libdhanyacef.so: the CEF side of the Blink backend. Runs in the Gecko
// parent process, on Gecko's main thread, driven by ZenCefRuntime through the
// C ABI in DhanyaCefShim.h. The future CefBackend's CEF-facing code (clients,
// render handlers) belongs here too, behind the same kind of C table.

#include "DhanyaCefShim.h"

#include <string>

#include "include/cef_app.h"
#include "include/cef_browser_process_handler.h"
#include "include/cef_version.h"

namespace {

class DhanyaCefApp final : public CefApp, public CefBrowserProcessHandler {
 public:
  DhanyaCefApp(DhanyaCefScheduleWorkFn aSchedule, void* aClosure,
               const char* aOzonePlatform)
      : mSchedule(aSchedule),
        mClosure(aClosure),
        mOzonePlatform(aOzonePlatform ? aOzonePlatform : "") {}

  CefRefPtr<CefBrowserProcessHandler> GetBrowserProcessHandler() override {
    return this;
  }

  void OnBeforeCommandLineProcessing(
      const CefString& aProcessType,
      CefRefPtr<CefCommandLine> aCommandLine) override {
    // Settings that must never be reachable from outside: the sandbox stays
    // on and no DevTools port is opened (see the spec's Security section).
    // command_line_args_disabled already ignores the process's own argv.
    for (const char* banned :
         {"no-sandbox", "remote-debugging-port", "remote-debugging-pipe"}) {
      aCommandLine->RemoveSwitch(banned);
    }
    // Browser process only; Chromium forwards it to its subprocesses.
    if (!mOzonePlatform.empty() && aProcessType.empty()) {
      aCommandLine->AppendSwitchWithValue("ozone-platform", mOzonePlatform);
    }
  }

  void OnScheduleMessagePumpWork(int64_t aDelayMs) override {
    // Any thread. The host only posts a task; it never runs CEF work here.
    if (mSchedule) {
      mSchedule(aDelayMs, mClosure);
    }
  }

 private:
  DhanyaCefScheduleWorkFn mSchedule;
  void* mClosure;
  std::string mOzonePlatform;

  IMPLEMENT_REFCOUNTING(DhanyaCefApp);
};

// CEF keeps pointers into argv for the process lifetime.
char gArgv0[] = "dhanya-cef";
char* gArgv[] = {gArgv0, nullptr};

bool gInitialized = false;

const char* ShimVersion() { return CEF_VERSION; }

int ShimInitialize(const DhanyaCefInitParams* aParams) {
  if (gInitialized || !aParams ||
      aParams->struct_size < sizeof(DhanyaCefInitParams) ||
      !aParams->helper_path || !aParams->root_cache_path ||
      !aParams->schedule_work) {
    return 0;
  }

  // A synthetic argv: Gecko's command line must not reach Chromium.
  CefMainArgs mainArgs(1, gArgv);

  CefSettings settings;
  settings.no_sandbox = false;
  settings.windowless_rendering_enabled = true;
  settings.external_message_pump = true;
  settings.multi_threaded_message_loop = false;
  settings.command_line_args_disabled = true;
  settings.remote_debugging_port = 0;
  settings.log_severity = LOGSEVERITY_WARNING;
  CefString(&settings.browser_subprocess_path) = aParams->helper_path;
  CefString(&settings.root_cache_path) = aParams->root_cache_path;
  CefString(&settings.cache_path) = aParams->root_cache_path;
  if (aParams->resources_dir) {
    CefString(&settings.resources_dir_path) = aParams->resources_dir;
  }
  if (aParams->locales_dir) {
    CefString(&settings.locales_dir_path) = aParams->locales_dir;
  }
  if (aParams->log_file) {
    CefString(&settings.log_file) = aParams->log_file;
  }
  if (aParams->locale) {
    CefString(&settings.locale) = aParams->locale;
  }

  CefRefPtr<DhanyaCefApp> app =
      new DhanyaCefApp(aParams->schedule_work, aParams->schedule_closure,
                       aParams->ozone_platform);
  if (!CefInitialize(mainArgs, settings, app, nullptr)) {
    return 0;
  }
  gInitialized = true;
  return 1;
}

void ShimDoWork() {
  if (gInitialized) {
    CefDoMessageLoopWork();
  }
}

void ShimShutdown() {
  if (gInitialized) {
    CefShutdown();
    gInitialized = false;
  }
}

const DhanyaCefApi kApi = {
    DHANYA_CEF_SHIM_ABI, ShimVersion, ShimInitialize, ShimDoWork, ShimShutdown,
};

}  // namespace

extern "C" __attribute__((visibility("default"))) const DhanyaCefApi*
DhanyaCef_GetApi() {
  return &kApi;
}
