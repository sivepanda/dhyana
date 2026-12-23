/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "HelperMedia.h"

#include <list>
#include <set>
#include <string>
#include <utility>

#include "../host/MediaMessages.h"
#include "include/cef_render_process_handler.h"
#include "include/cef_v8.h"

namespace dhyana {

namespace {

const char kMethod[] = "requestMediaKeySystemAccess";

// Runs when a request for a DRM system was rejected.
class OnRejected final : public CefV8Handler {
 public:
  explicit OnRejected(const char* aSystem) : mSystem(aSystem) {}

  bool Execute(const CefString&, CefRefPtr<CefV8Value>,
               const CefV8ValueList& aArgs, CefRefPtr<CefV8Value>& aRet,
               CefString&) override {
    aRet = CefV8Value::CreateUndefined();
    // NotSupportedError: this browser can't. Anything else is the page's own
    // doing (SecurityError: a frame without allow="encrypted-media";
    // TypeError: bad arguments), and Gecko would refuse it as well.
    if (aArgs.empty() || !aArgs[0]->IsObject()) return true;
    CefRefPtr<CefV8Value> name = aArgs[0]->GetValue("name");
    if (!name || !name->IsString() ||
        name->GetStringValue() != "NotSupportedError") {
      return true;
    }
    CefRefPtr<CefV8Context> context = CefV8Context::GetCurrentContext();
    CefRefPtr<CefFrame> frame = context ? context->GetFrame() : nullptr;
    if (!frame) return true;
    CefRefPtr<CefProcessMessage> msg =
        CefProcessMessage::Create(kEmeBlockedMessage);
    msg->GetArgumentList()->SetString(0, mSystem);
    frame->SendProcessMessage(PID_BROWSER, msg);
    return true;
  }

 private:
  const char* mSystem;
  IMPLEMENT_REFCOUNTING(OnRejected);
};

// Stands in for navigator.requestMediaKeySystemAccess in one script context:
// calls the real one, and listens in on requests for DRM systems.
class RequestHook final : public CefV8Handler {
 public:
  RequestHook(CefRefPtr<CefV8Value> aOriginal, CefRefPtr<CefV8Value> aThen)
      : mOriginal(aOriginal), mThen(aThen) {}

  // The values keep their context alive: let go of them with it.
  void Drop() {
    mOriginal = nullptr;
    mThen = nullptr;
  }

  bool Execute(const CefString&, CefRefPtr<CefV8Value> aThis,
               const CefV8ValueList& aArgs, CefRefPtr<CefV8Value>& aRet,
               CefString& aException) override {
    if (!mOriginal) {
      aException = "The document is gone.";
      return true;
    }
    aRet = mOriginal->ExecuteFunction(aThis, aArgs);
    // Null: it threw, and the exception is already on its way to the page.
    if (!aRet || !aRet->IsPromise()) return true;
    if (aArgs.empty() || !aArgs[0]->IsString()) return true;
    const char* family = KeySystemFamily(aArgs[0]->GetStringValue());
    // Once per page and system is enough.
    if (!family || !mWatched.insert(family).second) return true;
    CefV8ValueList handlers;
    handlers.push_back(CefV8Value::CreateUndefined());
    // CEF makes no function without a name.
    handlers.push_back(
        CefV8Value::CreateFunction("onRejected", new OnRejected(family)));
    mThen->ExecuteFunction(aRet, handlers);
    return true;
  }

 private:
  CefRefPtr<CefV8Value> mOriginal;
  CefRefPtr<CefV8Value> mThen;  // Promise.prototype.then, before the page ran
  std::set<std::string> mWatched;
  IMPLEMENT_REFCOUNTING(RequestHook);
};

class MediaApp final : public CefApp, public CefRenderProcessHandler {
 public:
  CefRefPtr<CefRenderProcessHandler> GetRenderProcessHandler() override {
    return this;
  }

  void OnContextCreated(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame,
                        CefRefPtr<CefV8Context> aContext) override {
    // Also called for isolated worlds (autofill's); pages can't use those.
    if (!aContext->IsSame(aFrame->GetV8Context())) return;
    CefRefPtr<CefV8Value> global = aContext->GetGlobal();
    CefRefPtr<CefV8Value> proto = Prototype(global, "Navigator");
    if (!proto) return;
    CefRefPtr<CefV8Value> original = proto->GetValue(kMethod);
    // Missing in insecure contexts.
    if (!original || !original->IsFunction()) return;
    CefRefPtr<CefV8Value> promise = Prototype(global, "Promise");
    CefRefPtr<CefV8Value> then = promise ? promise->GetValue("then") : nullptr;
    if (!then || !then->IsFunction()) return;
    original->SetRethrowExceptions(true);
    CefRefPtr<RequestHook> hook = new RequestHook(original, then);
    if (proto->SetValue(kMethod, CefV8Value::CreateFunction(kMethod, hook),
                        V8_PROPERTY_ATTRIBUTE_NONE)) {
      mHooks.emplace_back(aContext, hook);
    }
  }

  void OnContextReleased(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>,
                         CefRefPtr<CefV8Context> aContext) override {
    for (auto it = mHooks.begin(); it != mHooks.end(); ++it) {
      if (it->first->IsSame(aContext)) {
        it->second->Drop();
        mHooks.erase(it);
        return;
      }
    }
  }

 private:
  static CefRefPtr<CefV8Value> Prototype(CefRefPtr<CefV8Value> aGlobal,
                                         const char* aClass) {
    CefRefPtr<CefV8Value> ctor = aGlobal->GetValue(aClass);
    if (!ctor || !ctor->IsFunction()) return nullptr;
    CefRefPtr<CefV8Value> proto = ctor->GetValue("prototype");
    return proto && proto->IsObject() ? proto : nullptr;
  }

  std::list<std::pair<CefRefPtr<CefV8Context>, CefRefPtr<RequestHook>>> mHooks;
  IMPLEMENT_REFCOUNTING(MediaApp);
};

}  // namespace

CefRefPtr<CefApp> CreateMediaApp() { return new MediaApp(); }

}  // namespace dhyana
