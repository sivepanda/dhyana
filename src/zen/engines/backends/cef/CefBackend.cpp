/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "CefBackend.h"

#include <cmath>

#include "CefHost.h"
#include "CefHostMessages.h"
#include "CefView.h"
#include "DhanyaHostProtocol.h"
#include "js/PropertyAndElement.h"
#include "jsapi.h"
#include "mozilla/Logging.h"
#include "mozilla/Services.h"
#include "mozilla/dom/Promise.h"
#include "mozilla/zen/ZenCefRuntime.h"
#include "nsIObserverService.h"
#include "nsJSUtils.h"
#include "nsXULAppAPI.h"
#include "xpcpublic.h"

namespace zen {

using mozilla::dom::Promise;
using mozilla::zen::ZenCefRuntime;
using Kind = cefhost::InMessage::Kind;

static mozilla::LazyLogModule gBackendLog("ZenCefHost");
#define BACKEND_LOG(...) \
  MOZ_LOG(gBackendLog, mozilla::LogLevel::Info, (__VA_ARGS__))

static constexpr const char* kWillShutdown = "xpcom-will-shutdown";

// CefContext
// ----------

NS_IMPL_ISUPPORTS(CefContext, nsIZenEngineContext)

NS_IMETHODIMP
CefContext::GetUserContextId(uint32_t* aUserContextId) {
  *aUserContextId = mUserContextId;
  return NS_OK;
}

NS_IMETHODIMP
CefContext::GetIsPrivate(bool* aIsPrivate) {
  *aIsPrivate = mIsPrivate;
  return NS_OK;
}

NS_IMETHODIMP
CefContext::GetDataDir(nsAString& aDataDir) {
  aDataDir = mDataDir;
  return NS_OK;
}

NS_IMETHODIMP
CefContext::ClearData(uint32_t aFlags, const nsACString& aOrigin,
                      JSContext* aCx, Promise** aPromise) {
  // Needs a host message (CefRequestContext::ClearCertificateExceptions,
  // CefCookieManager::DeleteCookies, ...); not in protocol v1.
  nsIGlobalObject* global = xpc::CurrentNativeGlobal(aCx);
  NS_ENSURE_TRUE(global, NS_ERROR_UNEXPECTED);
  mozilla::ErrorResult rv;
  RefPtr<Promise> promise = Promise::Create(global, rv);
  if (rv.Failed()) {
    return rv.StealNSResult();
  }
  promise->MaybeReject(NS_ERROR_NOT_IMPLEMENTED);
  promise.forget(aPromise);
  return NS_OK;
}

// CefBackend
// ----------

NS_IMPL_ISUPPORTS(CefBackend, nsIZenEngineBackend, nsIZenCefBackendTesting,
                  nsIObserver)

CefBackend::CefBackend() = default;

CefBackend::~CefBackend() { StopHost(); }

NS_IMETHODIMP
CefBackend::GetId(nsACString& aId) {
  aId.AssignLiteral("blink");
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::GetVersion(nsACString& aVersion) {
  if (!mCefVersion.IsEmpty()) {
    aVersion = mCefVersion;
  } else {
    ZenCefRuntime::GetVersion(aVersion);
  }
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::GetAvailable(bool* aAvailable) {
  *aAvailable = XRE_IsParentProcess() && ZenCefRuntime::IsAvailable();
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::Init(const nsAString& aProfileDir) {
  // The host starts with the first view, not here: init() comes with the
  // first getContext, and a context alone doesn't need Blink running.
  mProfileDir = aProfileDir;
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::Shutdown() {
  StopHost();
  mContexts.Clear();
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::GetContext(uint32_t aUserContextId, bool aIsPrivate,
                       nsIZenEngineContext** aContext) {
  NS_ENSURE_ARG_POINTER(aContext);
  nsAutoCString key;
  key.AppendInt(aUserContextId);
  key.Append(aIsPrivate ? ":private" : ":normal");
  nsCOMPtr<nsIZenEngineContext>& ctx = mContexts.LookupOrInsert(key);
  if (!ctx) {
    nsString dataDir;
    if (aIsPrivate) {
      dataDir.SetIsVoid(true);
    } else {
      // The host keeps the data in <root-cache>/ctx-<n> (HOST_PROTOCOL.md).
      dataDir = mProfileDir;
      dataDir.AppendLiteral("/engines/blink/ctx-");
      dataDir.AppendInt(aUserContextId);
    }
    ctx = new CefContext(aUserContextId, aIsPrivate, dataDir);
  }
  nsCOMPtr<nsIZenEngineContext> result = ctx;
  result.forget(aContext);
  return NS_OK;
}

namespace {

/** Reads the optional keys of createView's opts. */
struct ViewOptions {
  nsCString mURL;
  double mWidth = 0;
  double mHeight = 0;
  double mDpr = 1;
  bool mActive = false;

  bool Read(JSContext* aCx, JS::Handle<JS::Value> aOpts) {
    if (!aOpts.isObject()) {
      return true;
    }
    JS::Rooted<JSObject*> obj(aCx, &aOpts.toObject());
    JS::Rooted<JS::Value> v(aCx);
    if (!JS_GetProperty(aCx, obj, "initialURL", &v)) {
      return false;
    }
    if (v.isString()) {
      nsAutoJSString str;
      if (!str.init(aCx, v)) {
        return false;
      }
      CopyUTF16toUTF8(str, mURL);
    }
    auto number = [&](const char* aName, double& aOut) {
      if (!JS_GetProperty(aCx, obj, aName, &v)) {
        return false;
      }
      if (v.isNumber() && std::isfinite(v.toNumber())) {
        aOut = v.toNumber();
      }
      return true;
    };
    if (!number("width", mWidth) || !number("height", mHeight) ||
        !number("devicePixelRatio", mDpr)) {
      return false;
    }
    if (!JS_GetProperty(aCx, obj, "active", &v)) {
      return false;
    }
    mActive = JS::ToBoolean(v);
    if (mDpr <= 0) {
      mDpr = 1;
    }
    return true;
  }
};

}  // namespace

NS_IMETHODIMP
CefBackend::CreateView(nsIZenEngineContext* aContext,
                       JS::Handle<JS::Value> aOpts, JSContext* aCx,
                       nsIZenEngineView** aView) {
  NS_ENSURE_ARG_POINTER(aView);
  MOZ_ASSERT(NS_IsMainThread());
  ViewOptions opts;
  if (!opts.Read(aCx, aOpts)) {
    JS_ClearPendingException(aCx);
    return NS_ERROR_INVALID_ARG;
  }
  nsCOMPtr<nsIZenEngineContext> ctx = aContext;
  if (!ctx) {
    nsresult rv = GetContext(0, false, getter_AddRefs(ctx));
    NS_ENSURE_SUCCESS(rv, rv);
  }
  uint32_t userContextId = 0;
  bool isPrivate = false;
  ctx->GetUserContextId(&userContextId);
  ctx->GetIsPrivate(&isPrivate);

  nsresult rv = EnsureHost();
  NS_ENSURE_SUCCESS(rv, rv);

  uint32_t id = mNextViewId++;
  RefPtr<CefView> view = new CefView(this, id, ctx, opts.mURL);
  mViews.InsertOrUpdate(id, view.get());
  // 0xFFFFFFFF: white until the page paints, as in Chromium.
  Send(cefhost::CreateView(id, userContextId, isPrivate, opts.mURL,
                           opts.mWidth, opts.mHeight, opts.mDpr,
                           /* aWantsShared */ false, 0xFFFFFFFFu,
                           /* aFrameRate */ 0));
  view->InitState(opts.mWidth, opts.mHeight, opts.mDpr, opts.mActive);
  view.forget(aView);
  return NS_OK;
}

nsresult CefBackend::EnsureHost() {
  if (mHost) {
    return NS_OK;
  }
  bool available = false;
  GetAvailable(&available);
  NS_ENSURE_TRUE(available, NS_ERROR_NOT_AVAILABLE);
  NS_ENSURE_TRUE(!mProfileDir.IsEmpty(), NS_ERROR_NOT_INITIALIZED);

  NS_ConvertUTF16toUTF8 root(mProfileDir);
  root.AppendLiteral("/engines/blink");
  nsresult rv = NS_OK;
  mHost = CefHost::Launch(this, root, &rv);
  if (!mHost) {
    return NS_FAILED(rv) ? rv : NS_ERROR_FAILURE;
  }
  mHostReady = false;
  AddShutdownObserver();
  return NS_OK;
}

void CefBackend::ConnectForTesting(mozilla::UniqueFileHandle aSocket) {
  StopHost();
  if (mProfileDir.IsEmpty()) {
    mProfileDir.AssignLiteral("/nonexistent");
  }
  mHost = CefHost::ConnectForTesting(this, std::move(aSocket));
  mHostReady = false;
}

void CefBackend::AddShutdownObserver() {
  if (mObserving) {
    return;
  }
  if (nsCOMPtr<nsIObserverService> obs = mozilla::services::GetObserverService()) {
    mObserving = NS_SUCCEEDED(obs->AddObserver(this, kWillShutdown, false));
  }
}

void CefBackend::StopHost() {
  if (RefPtr<CefHost> host = std::move(mHost)) {
    host->Shutdown();
  }
  mHostReady = false;
}

NS_IMETHODIMP
CefBackend::Observe(nsISupports*, const char* aTopic, const char16_t*) {
  if (!strcmp(aTopic, kWillShutdown)) {
    StopHost();
    if (nsCOMPtr<nsIObserverService> obs =
            mozilla::services::GetObserverService()) {
      obs->RemoveObserver(this, kWillShutdown);
    }
    mObserving = false;
  }
  return NS_OK;
}

void CefBackend::Send(cefhost::OutMessage&& aMsg) {
  if (mHost) {
    mHost->Send(std::move(aMsg));
  }
}

void CefBackend::ViewClosed(CefView* aView) {
  if (mViews.Get(aView->Id()) == aView) {
    mViews.Remove(aView->Id());
  }
  if (mHost) {
    mHost->ForgetView(aView->Id());
  }
}

void CefBackend::OnHostMessage(CefHost* aHost, cefhost::InMessage& aMsg) {
  if (aHost != mHost) {
    return;
  }
  if (aMsg.mViewId == 0) {
    if (aMsg.mKind == Kind::HelloReply) {
      if (aMsg.mProtocolVersion != cefhost::ProtocolVersion()) {
        BACKEND_LOG("host speaks protocol %u, Gecko %u", aMsg.mProtocolVersion,
                    cefhost::ProtocolVersion());
        RefPtr<CefHost> host = mHost;
        host->Kill();  // OnHostGone follows.
        return;
      }
      mHostReady = true;
      mHostFeatures = aMsg.mHostFeatures;
      if (!aMsg.mCefVersion.IsEmpty()) {
        mCefVersion = aMsg.mCefVersion;
      }
      BACKEND_LOG("host %d ready: CEF %s, shared textures %d",
                  int(aHost->Pid()), mCefVersion.get(),
                  int(aMsg.mSharedTextureSupported));
    }
    return;
  }
  if (RefPtr<CefView> view = mViews.Get(aMsg.mViewId)) {
    view->HandleMessage(aMsg);
  }
}

void CefBackend::OnHostFrames(CefHost* aHost, uint32_t aViewId) {
  if (aHost != mHost) {
    return;
  }
  RefPtr<CefView> view = mViews.Get(aViewId);
  if (!view) {
    return;
  }
  for (uint32_t layer = 0; layer < cefhost::kLayerCount; ++layer) {
    if (auto frame = aHost->TakeFrame(aViewId, layer)) {
      view->PresentFrame(layer, std::move(*frame));
    }
  }
}

void CefBackend::OnHostGone(CefHost* aHost) {
  if (aHost != mHost) {
    return;
  }
  BACKEND_LOG("host %d is gone; %u Blink views crashed", int(aHost->Pid()),
              mViews.Count());
  mHost = nullptr;
  mHostReady = false;
  nsTArray<RefPtr<CefView>> views;
  for (CefView* view : mViews.Values()) {
    views.AppendElement(view);
  }
  // Dead views stay registered until closed; they no longer talk to a host.
  for (auto& view : views) {
    view->OnCrashed("host-exited"_ns);
  }
}

// nsIZenCefBackendTesting

NS_IMETHODIMP
CefBackend::GetHostPid(int32_t* aPid) {
  *aPid = mHost ? mHost->Pid() : 0;
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::GetHostReady(bool* aReady) {
  *aReady = mHost && mHostReady;
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::GetDeviceChoosersSupported(bool* aSupported) {
  *aSupported = mHost && mHostReady &&
                (mHostFeatures & DHANYA_HOST_FEATURE_DEVICE_CHOOSER);
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::GetViewCount(uint32_t* aCount) {
  *aCount = mViews.Count();
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::KillHostForTesting() {
  if (mHost) {
    mHost->Kill();
  }
  return NS_OK;
}

}  // namespace zen
