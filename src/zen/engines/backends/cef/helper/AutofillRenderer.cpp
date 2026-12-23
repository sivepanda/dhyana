/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "AutofillRenderer.h"

#include "include/cef_frame.h"

#ifndef CEF_HAS_FRAME_ISOLATED_WORLD

namespace dhyana {
CefRefPtr<CefApp> CreateAutofillApp() { return nullptr; }
}  // namespace dhyana

#else

#include <map>
#include <string>
#include <utility>

#include "AutofillContentScript.h"  // generated from AutofillContent.js
#include "AutofillMessages.h"
#include "include/base/cef_callback.h"
#include "include/cef_render_process_handler.h"
#include "include/cef_v8.h"
#include "include/wrapper/cef_closure_task.h"
#include "include/wrapper/cef_helpers.h"

namespace dhyana {

namespace {

bool IsWebOrigin(const std::string& aOrigin) {
  return aOrigin.rfind("https://", 0) == 0 || aOrigin.rfind("http://", 0) == 0;
}

// The script's `send(kind, documentId, x, y, width, height, json)`. Only the
// isolated world has a reference to it.
class SendHandler final : public CefV8Handler {
 public:
  explicit SendHandler(CefRefPtr<CefFrame> aFrame) : mFrame(aFrame) {}

  bool Execute(const CefString&, CefRefPtr<CefV8Value>,
               const CefV8ValueList& aArgs, CefRefPtr<CefV8Value>&,
               CefString&) override {
    if (aArgs.size() != 7 || !aArgs[0]->IsInt() || !aArgs[1]->IsString() ||
        !aArgs[6]->IsString() || !mFrame->IsValid()) {
      return true;
    }
    CefRect rect;
    int* const out[] = {&rect.x, &rect.y, &rect.width, &rect.height};
    for (int i = 0; i < 4; ++i) {
      if (!aArgs[2 + i]->IsInt()) return true;
      *out[i] = aArgs[2 + i]->GetIntValue();
    }
    if (!rect.IsEmpty()) rect = mFrame->ConvertRectToRootView(rect);

    CefRefPtr<CefProcessMessage> message =
        CefProcessMessage::Create(kAutofillEventMessage);
    CefRefPtr<CefListValue> args = message->GetArgumentList();
    args->SetInt(0, aArgs[0]->GetIntValue());
    args->SetString(1, aArgs[1]->GetStringValue());
    args->SetString(2, mFrame->GetSecurityOrigin());
    args->SetInt(3, rect.x);
    args->SetInt(4, rect.y);
    args->SetInt(5, rect.width);
    args->SetInt(6, rect.height);
    args->SetString(7, aArgs[6]->GetStringValue());
    mFrame->SendProcessMessage(PID_BROWSER, message);
    return true;
  }

 private:
  CefRefPtr<CefFrame> mFrame;
  IMPLEMENT_REFCOUNTING(SendHandler);
};

class AutofillApp final : public CefApp, public CefRenderProcessHandler {
 public:
  CefRefPtr<CefRenderProcessHandler> GetRenderProcessHandler() override {
    return this;
  }

  void OnContextCreated(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame,
                        CefRefPtr<CefV8Context> aContext) override {
    // Also called for isolated worlds, ours included.
    if (mCreating || !aContext->IsSame(aFrame->GetV8Context())) return;
    if (!IsWebOrigin(aFrame->GetSecurityOrigin())) return;
    Start(aFrame);
  }

  void OnContextReleased(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame,
                         CefRefPtr<CefV8Context> aContext) override {
    auto it = mScripts.find(aFrame->GetIdentifier());
    if (it != mScripts.end() && it->second.context->IsSame(aContext)) {
      mScripts.erase(it);
    }
  }

  bool OnProcessMessageReceived(CefRefPtr<CefBrowser>,
                                CefRefPtr<CefFrame> aFrame,
                                CefProcessId aSource,
                                CefRefPtr<CefProcessMessage> aMessage) override {
    const CefString name = aMessage->GetName();
    const bool rescan = name == kAutofillRescanMessage;
    if (!rescan && name != kAutofillCommandMessage) return false;
    if (aSource != PID_BROWSER) return true;
    auto it = mScripts.find(aFrame->GetIdentifier());
    if (it == mScripts.end()) return true;
    if (rescan) {
      Call(it->second, CefString(), "{\"op\":\"rescan\"}");
      return true;
    }
    CefRefPtr<CefListValue> args = aMessage->GetArgumentList();
    if (!args || args->GetSize() != kAutofillCommandArgs ||
        args->GetString(1).ToString() !=
            aFrame->GetSecurityOrigin().ToString()) {
      return true;
    }
    Call(it->second, args->GetString(0), args->GetString(2));
    return true;
  }

 private:
  struct Script {
    CefRefPtr<CefV8Context> context;
    CefRefPtr<CefV8Value> command;  // the function the script returned
  };

  void Start(CefRefPtr<CefFrame> aFrame) {
    mCreating = true;
    CefRefPtr<CefV8Context> context = aFrame->GetIsolatedV8Context();
    mCreating = false;
    if (!context || !context->IsValid() || !context->Enter()) return;

    Script script{context, nullptr};
    CefRefPtr<CefV8Value> main;
    CefRefPtr<CefV8Exception> exception;
    // Errors name this file, never page data.
    if (context->Eval(kAutofillContentScript, "dhyana-autofill.js", 1, main,
                      exception) &&
        main && main->IsFunction()) {
      CefV8ValueList args;
      args.push_back(CefV8Value::CreateFunction("send", new SendHandler(aFrame)));
      CefRefPtr<CefV8Value> command = main->ExecuteFunction(nullptr, args);
      if (command && command->IsFunction()) script.command = command;
    } else if (exception) {
      LOG(ERROR) << "dhyana autofill script: "
                 << exception->GetMessage().ToString() << " at line "
                 << exception->GetLineNumber();
    }
    context->Exit();
    if (script.command) mScripts[aFrame->GetIdentifier()] = script;
  }

  // aDocumentId: the document the command is for, checked by the script.
  static void Call(const Script& aScript, const CefString& aDocumentId,
                   const CefString& aJson) {
    CefRefPtr<CefV8Context> context = aScript.context;
    CefRefPtr<CefV8Value> command = aScript.command;
    if (!context->IsValid() || !context->Enter()) return;
    CefV8ValueList args;
    args.push_back(CefV8Value::CreateString(aDocumentId));
    args.push_back(CefV8Value::CreateString(aJson));
    command->ExecuteFunction(nullptr, args);
    context->Exit();
  }

  bool mCreating = false;
  std::map<std::string, Script> mScripts;  // by frame identifier

  IMPLEMENT_REFCOUNTING(AutofillApp);
};

}  // namespace

CefRefPtr<CefApp> CreateAutofillApp() { return new AutofillApp(); }

}  // namespace dhyana

#endif  // CEF_HAS_FRAME_ISOLATED_WORLD
