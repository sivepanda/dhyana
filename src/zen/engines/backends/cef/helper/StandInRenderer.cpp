/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "StandInRenderer.h"

#include "include/cef_frame.h"

#ifndef CEF_HAS_FRAME_ISOLATED_WORLD

namespace dhyana {
CefRefPtr<CefApp> CreateStandInApp() { return nullptr; }
}  // namespace dhyana

#else

#include <map>
#include <string>
#include <vector>

#include "StandInMessages.h"
#include "include/cef_render_process_handler.h"
#include "include/cef_v8.h"

namespace dhyana {

namespace {

// The script's `send(json)`. Only the isolated world has a reference to it.
class SendHandler final : public CefV8Handler {
 public:
  explicit SendHandler(CefRefPtr<CefFrame> aFrame) : mFrame(aFrame) {}

  bool Execute(const CefString&, CefRefPtr<CefV8Value>,
               const CefV8ValueList& aArgs, CefRefPtr<CefV8Value>&,
               CefString&) override {
    if (aArgs.size() == 1 && aArgs[0]->IsString() && mFrame->IsValid()) {
      CefRefPtr<CefProcessMessage> message =
          CefProcessMessage::Create(kStandInMessage);
      message->GetArgumentList()->SetString(0, aArgs[0]->GetStringValue());
      mFrame->SendProcessMessage(PID_BROWSER, message);
    }
    return true;
  }

 private:
  CefRefPtr<CefFrame> mFrame;
  IMPLEMENT_REFCOUNTING(SendHandler);
};

class StandInApp final : public CefApp, public CefRenderProcessHandler {
 public:
  CefRefPtr<CefRenderProcessHandler> GetRenderProcessHandler() override {
    return this;
  }

  void OnContextReleased(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame,
                         CefRefPtr<CefV8Context> aContext) override {
    auto it = mFrames.find(aFrame->GetIdentifier());
    if (it != mFrames.end() && it->second.context->IsSame(aContext)) {
      mFrames.erase(it);
    }
  }

  bool OnProcessMessageReceived(
      CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame, CefProcessId aSource,
      CefRefPtr<CefProcessMessage> aMessage) override {
    const CefString name = aMessage->GetName();
    const bool run = name == kStandInRunMessage;
    if (!run && name != kStandInMessage) return false;
    if (aSource != PID_BROWSER) return true;
    const CefString text = aMessage->GetArgumentList()->GetString(0);
    if (run) {
      Run(aFrame, text);
    } else {
      Tell(aFrame, text);
    }
    return true;
  }

 private:
  struct Scripts {
    CefRefPtr<CefV8Context> context;
    // By source: a page may ask for the same embed script many times.
    std::map<std::string, CefRefPtr<CefV8Value> > commands;
  };

  void Run(CefRefPtr<CefFrame> aFrame, const CefString& aSource) {
    CefRefPtr<CefV8Context> context = aFrame->GetIsolatedV8Context();
    if (!context || !context->IsValid()) return;
    const std::string id = aFrame->GetIdentifier();
    auto it = mFrames.find(id);
    if (it == mFrames.end() || !it->second.context->IsSame(context)) {
      it = mFrames.insert_or_assign(id, Scripts{context, {}}).first;
    }
    const std::string source = aSource;
    if (it->second.commands.count(source) || !context->Enter()) return;

    CefRefPtr<CefV8Value> main;
    CefRefPtr<CefV8Exception> exception;
    CefRefPtr<CefV8Value> command;
    if (context->Eval(aSource, "firefox-stand-in.js", 1, main, exception) &&
        main && main->IsFunction()) {
      CefV8ValueList args;
      args.push_back(
          CefV8Value::CreateFunction("send", new SendHandler(aFrame)));
      command = main->ExecuteFunction(nullptr, args);
    } else if (exception) {
      LOG(ERROR) << "stand-in script: " << exception->GetMessage().ToString()
                 << " at line " << exception->GetLineNumber();
    }
    context->Exit();
    // The script may have changed the page, and with it mFrames.
    it = mFrames.find(id);
    if (it != mFrames.end() && command && command->IsFunction()) {
      it->second.commands[source] = command;
    }
  }

  void Tell(CefRefPtr<CefFrame> aFrame, const CefString& aJson) {
    auto it = mFrames.find(aFrame->GetIdentifier());
    if (it == mFrames.end()) return;
    CefRefPtr<CefV8Context> context = it->second.context;
    std::vector<CefRefPtr<CefV8Value> > commands;
    for (const auto& [source, command] : it->second.commands) {
      commands.push_back(command);
    }
    if (!context->IsValid() || !context->Enter()) return;
    for (const CefRefPtr<CefV8Value>& command : commands) {
      CefV8ValueList args;
      args.push_back(CefV8Value::CreateString(aJson));
      command->ExecuteFunction(nullptr, args);
    }
    context->Exit();
  }

  std::map<std::string, Scripts> mFrames;  // by frame identifier

  IMPLEMENT_REFCOUNTING(StandInApp);
};

}  // namespace

CefRefPtr<CefApp> CreateStandInApp() { return new StandInApp(); }

}  // namespace dhyana

#endif  // CEF_HAS_FRAME_ISOLATED_WORLD
