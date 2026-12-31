/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "NavigationRenderer.h"

#include "include/cef_frame.h"

#ifndef CEF_HAS_FRAME_ISOLATED_WORLD

namespace dhyana {
CefRefPtr<CefApp> CreateNavigationApp() { return nullptr; }
}  // namespace dhyana

#else

#include <map>
#include <string>

#include "NavigationContentScript.h"  // generated from ZenVimNavigationPage.js
#include "NavigationMessages.h"
#include "include/cef_render_process_handler.h"
#include "include/cef_v8.h"

namespace dhyana {

namespace {

// The script's `send(type, data, x, y)`.
class SendHandler final : public CefV8Handler {
 public:
  explicit SendHandler(CefRefPtr<CefFrame> aFrame) : mFrame(aFrame) {}

  bool Execute(const CefString&, CefRefPtr<CefV8Value>,
               const CefV8ValueList& aArgs, CefRefPtr<CefV8Value>&,
               CefString&) override {
    if (!mFrame->IsValid() || aArgs.empty() || !aArgs[0]->IsString()) {
      return true;
    }
    const CefString type = aArgs[0]->GetStringValue();
    if (type == "field") {
      mFrame->SendProcessMessage(
          PID_BROWSER, CefProcessMessage::Create(kNavigationFieldMessage));
      return true;
    }
    CefRefPtr<CefProcessMessage> message =
        CefProcessMessage::Create(kNavigationAnswerMessage);
    CefRefPtr<CefListValue> args = message->GetArgumentList();
    args->SetString(0, type);
    args->SetString(1, aArgs.size() > 1 && aArgs[1]->IsString()
                           ? aArgs[1]->GetStringValue()
                           : CefString());
    CefRect point;
    if (aArgs.size() > 3) {
      point = mFrame->ConvertRectToRootView(
          CefRect(int(aArgs[2]->GetDoubleValue()),
                  int(aArgs[3]->GetDoubleValue()), 1, 1));
    }
    args->SetInt(2, point.x);
    args->SetInt(3, point.y);
    mFrame->SendProcessMessage(PID_BROWSER, message);
    return true;
  }

 private:
  CefRefPtr<CefFrame> mFrame;
  IMPLEMENT_REFCOUNTING(SendHandler);
};

class NavigationApp final : public CefApp, public CefRenderProcessHandler {
 public:
  CefRefPtr<CefRenderProcessHandler> GetRenderProcessHandler() override {
    return this;
  }

  void OnContextReleased(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame,
                         CefRefPtr<CefV8Context> aContext) override {
    auto it = mScripts.find(aFrame->GetIdentifier());
    if (it != mScripts.end() && it->second.context->IsSame(aContext)) {
      mScripts.erase(it);
    }
  }

  bool OnProcessMessageReceived(
      CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame, CefProcessId aSource,
      CefRefPtr<CefProcessMessage> aMessage) override {
    if (aMessage->GetName() != kNavigationCommandMessage) return false;
    CefRefPtr<CefListValue> args = aMessage->GetArgumentList();
    if (aSource != PID_BROWSER || !args || args->GetSize() != 2) return true;
    if (!Run(aFrame, args->GetString(1)) && aFrame->IsValid()) {
      CefRefPtr<CefProcessMessage> refused =
          CefProcessMessage::Create(kNavigationRefusedMessage);
      refused->GetArgumentList()->SetInt(0, args->GetInt(0));
      aFrame->SendProcessMessage(PID_BROWSER, refused);
    }
    return true;
  }

 private:
  struct Script {
    CefRefPtr<CefV8Context> context;
    CefRefPtr<CefV8Value> command;  // the function the script returned
  };

  // Whether the frame did it.
  bool Run(CefRefPtr<CefFrame> aFrame, const CefString& aJson) {
    auto it = mScripts.find(aFrame->GetIdentifier());
    if (it != mScripts.end() && !it->second.context->IsValid()) {
      mScripts.erase(it);
      it = mScripts.end();
    }
    if (it == mScripts.end()) {
      Script script;
      if (!Start(aFrame, script)) return false;
      it = mScripts.emplace(aFrame->GetIdentifier(), script).first;
    }
    Script script = it->second;
    if (!script.context->Enter()) return false;
    CefV8ValueList args;
    args.push_back(CefV8Value::CreateString(aJson));
    CefRefPtr<CefV8Value> done = script.command->ExecuteFunction(nullptr, args);
    bool result = done && done->IsBool() && done->GetBoolValue();
    script.context->Exit();
    return result;
  }

  static bool Start(CefRefPtr<CefFrame> aFrame, Script& aScript) {
    CefRefPtr<CefV8Context> context = aFrame->GetIsolatedV8Context();
    if (!context || !context->IsValid() || !context->Enter()) return false;
    aScript.context = context;
    CefRefPtr<CefV8Value> main;
    CefRefPtr<CefV8Exception> exception;
    // Errors name this file, never page data.
    if (context->Eval(kNavigationContentScript, "dhyana-navigation.js", 1, main,
                      exception) &&
        main && main->IsFunction()) {
      CefV8ValueList args;
      args.push_back(context->GetGlobal());
      args.push_back(
          CefV8Value::CreateFunction("send", new SendHandler(aFrame)));
      CefRefPtr<CefV8Value> command = main->ExecuteFunction(nullptr, args);
      if (command && command->IsFunction()) aScript.command = command;
    } else if (exception) {
      LOG(ERROR) << "dhyana navigation script: "
                 << exception->GetMessage().ToString() << " at line "
                 << exception->GetLineNumber();
    }
    context->Exit();
    return !!aScript.command;
  }

  std::map<std::string, Script> mScripts;  // by frame identifier

  IMPLEMENT_REFCOUNTING(NavigationApp);
};

}  // namespace

CefRefPtr<CefApp> CreateNavigationApp() { return new NavigationApp(); }

}  // namespace dhyana

#endif  // CEF_HAS_FRAME_ISOLATED_WORLD
