/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// dhyana-cef-helper: CEF's browser_subprocess_path. Chromium launches it for
// its zygote, renderer, GPU and utility processes; the sandbox is set up by
// CEF inside CefExecuteProcess.

#include <unistd.h>

#include <vector>

#include "AutofillRenderer.h"
#include "HelperMedia.h"
#include "NavigationRenderer.h"
#include "StandInMessages.h"
#include "StandInRenderer.h"
#include "include/cef_app.h"
#include "include/cef_render_process_handler.h"
#include "include/cef_v8.h"

namespace {

// CEF takes one app per process: passes what renderers hear on to both parts.
class HelperApp final : public CefApp, public CefRenderProcessHandler {
 public:
  HelperApp() {
    Add(dhyana::CreateMediaApp());
    Add(dhyana::CreateAutofillApp());    // null without our CEF patch
    Add(dhyana::CreateNavigationApp());  // the same
    Add(dhyana::CreateStandInApp());     // the same
  }

  CefRefPtr<CefRenderProcessHandler> GetRenderProcessHandler() override {
    return this;
  }

#ifdef CEF_HAS_WINDOW_NOISE_EXCEPTIONS
  // Before the first page of a new browser. This process may have been started
  // in advance, with an older list.
  void OnBrowserCreated(CefRefPtr<CefBrowser>,
                        CefRefPtr<CefDictionaryValue> aInfo) override {
    if (aInfo && aInfo->HasKey(dhyana::kNoiseExceptionsMessage)) {
      SetNoiseExceptions(aInfo->GetList(dhyana::kNoiseExceptionsMessage));
    }
  }
#endif

  void OnContextCreated(CefRefPtr<CefBrowser> aBrowser,
                        CefRefPtr<CefFrame> aFrame,
                        CefRefPtr<CefV8Context> aContext) override {
    for (auto& part : mParts) part->OnContextCreated(aBrowser, aFrame, aContext);
  }

  void OnContextReleased(CefRefPtr<CefBrowser> aBrowser,
                         CefRefPtr<CefFrame> aFrame,
                         CefRefPtr<CefV8Context> aContext) override {
    for (auto& part : mParts) part->OnContextReleased(aBrowser, aFrame, aContext);
  }

  bool OnProcessMessageReceived(CefRefPtr<CefBrowser> aBrowser,
                                CefRefPtr<CefFrame> aFrame,
                                CefProcessId aSource,
                                CefRefPtr<CefProcessMessage> aMessage) override {
#ifdef CEF_HAS_WINDOW_NOISE_EXCEPTIONS
    if (aMessage->GetName() == dhyana::kNoiseExceptionsMessage) {
      if (aSource == PID_BROWSER) {
        SetNoiseExceptions(aMessage->GetArgumentList());
      }
      return true;
    }
#endif
    for (auto& part : mParts) {
      if (part->OnProcessMessageReceived(aBrowser, aFrame, aSource, aMessage)) {
        return true;
      }
    }
    return false;
  }

 private:
#ifdef CEF_HAS_WINDOW_NOISE_EXCEPTIONS
  void SetNoiseExceptions(CefRefPtr<CefListValue> aList) {
    if (aList->GetInt(1) < mNoisePolicy) return;
    mNoisePolicy = aList->GetInt(1);
    CefSetWindowNoiseExceptions(aList->GetString(0));
  }
  int mNoisePolicy = 0;
#endif

  void Add(CefRefPtr<CefApp> aPart) {
    if (aPart) mParts.push_back(aPart->GetRenderProcessHandler());
  }

  std::vector<CefRefPtr<CefRenderProcessHandler>> mParts;
  IMPLEMENT_REFCOUNTING(HelperApp);
};

}  // namespace

int main(int argc, char* argv[]) {
  CefMainArgs mainArgs(argc, argv);
  int exitCode = CefExecuteProcess(mainArgs, new HelperApp(), nullptr);
  // -1 means this was not started as a CEF subprocess (no --type switch).
  // _exit, not return: running static destructors after CefExecuteProcess
  // tripped the stack protector in the spike (tools/engine-spikes/cef).
  _exit(exitCode >= 0 ? exitCode : 1);
}
