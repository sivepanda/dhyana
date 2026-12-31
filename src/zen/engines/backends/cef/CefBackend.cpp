/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "CefBackend.h"

#include <cmath>

#include "CefFeatures.h"
#include "CefHost.h"
#include "CefHostMessages.h"
#include "CefView.h"
#include "CefVsync.h"
#include "DhyanaHostProtocol.h"
#include "js/PropertyAndElement.h"
#include "jsapi.h"
#include "mozilla/Components.h"
#include "mozilla/Logging.h"
#include "mozilla/Preferences.h"
#include "mozilla/Services.h"
#include "mozilla/dom/Promise.h"
#include "mozilla/zen/ZenCefRuntime.h"
#include "nsIGfxInfo.h"
#include "nsIObserverService.h"
#include "nsIPrefBranch.h"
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
                  nsIZenCefPrivacy, nsIZenEngineUIChannel, nsIObserver)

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
  double mFrameRate = 0;  // the display's refresh rate, Hz; 0: unknown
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
        !number("devicePixelRatio", mDpr) || !number("frameRate", mFrameRate)) {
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
  const uint32_t frameRate = ZenCefRuntime::FrameRate(opts.mFrameRate);
  const char* whyNot = "";
  const bool shared = WantsSharedFrames(&whyNot);
  BACKEND_LOG("view %u: %g fps display, rendering at %u fps, %s frames%s%s",
              id, opts.mFrameRate, frameRate, shared ? "dmabuf" : "shm",
              *whyNot ? ": " : "", whyNot);
  view->InitState(opts.mWidth, opts.mHeight, opts.mDpr, opts.mActive, shared,
                  frameRate, WantsVsyncFrames());
  SendCreateView(view, opts.mURL, shared, frameRate);
  view->SendActive();
  view.forget(aView);
  return NS_OK;
}

already_AddRefed<CefView> CefBackend::CreateDevToolsView(
    nsIZenEngineContext* aContext) {
  uint32_t id = mNextViewId++;
  RefPtr<CefView> view = new CefView(this, id, aContext, ""_ns);
  mViews.InsertOrUpdate(id, view.get());
  return view.forget();
}

nsresult CefBackend::EnsureHost() {
  if (mHost) {
    return NS_OK;
  }
  bool available = false;
  GetAvailable(&available);
  NS_ENSURE_TRUE(available, NS_ERROR_NOT_AVAILABLE);
  NS_ENSURE_TRUE(!mProfileDir.IsEmpty(), NS_ERROR_NOT_INITIALIZED);
  // Never Chromium with its own defaults: Zen's proxy would be bypassed.
  NS_ENSURE_TRUE(!mPrivacyPolicy.IsVoid(), NS_ERROR_NOT_INITIALIZED);

  NS_ConvertUTF16toUTF8 root(mProfileDir);
  root.AppendLiteral("/engines/blink");
  nsresult rv = NS_OK;
  mHost = CefHost::Launch(this, root, mPrivacyPolicy, &rv);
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
  if (mVsync) {
    mVsync->Shutdown();
  }
  RefPtr<CefHost> host = std::move(mHost);
  mHostReady = false;
  if (host) {
    host->Shutdown();
    NotifyHostGone();
  }
}

void CefBackend::NotifyHostGone() {
  mUIText.Truncate();
  if (nsCOMPtr<nsIObserverService> obs = mozilla::services::GetObserverService()) {
    obs->NotifyObservers(nullptr, "zen-engine-host-gone", nullptr);
  }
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

bool CefBackend::WantsSharedFrames(const char** aWhyNot) const {
  auto no = [&](const char* aWhy) {
    if (aWhyNot) {
      *aWhyNot = aWhy;
    }
    return false;
  };
  if (mSharedBroken) {
    return no("it failed earlier this session");
  }
  if (getenv("DHYANA_CEF_DISABLE_SHARED")) {
    return no("DHYANA_CEF_DISABLE_SHARED");
  }
  // zen.engines.blink.gpu-frames: 0 never, 1 always (where it can work),
  // 2 (default) only where it was tested. A bool pref still works.
  // DHYANA_CEF_DMABUF=1 is the same as 1.
  static constexpr const char* kPref = "zen.engines.blink.gpu-frames";
  int32_t mode = 2;
  switch (mozilla::Preferences::GetType(kPref)) {
    case nsIPrefBranch::PREF_BOOL:
      mode = mozilla::Preferences::GetBool(kPref) ? 1 : 0;
      break;
    case nsIPrefBranch::PREF_INT:
      mode = mozilla::Preferences::GetInt(kPref, 2);
      break;
    default:
      break;
  }
  if (getenv("DHYANA_CEF_DMABUF")) {
    mode = 1;
  }
  if (mode == 0) {
    return no("zen.engines.blink.gpu-frames is 0");
  }
  // Tests: ask even where it can't work (the host then sends shm).
  if (getenv("DHYANA_CEF_FORCE_SHARED_REQUEST")) {
    return true;
  }
  if (!mHostShared) {
    return no("the host has no shared textures");
  }
  if (!ZenCefRuntime::SupportsSharedTexture()) {
    return no("headless or no DISPLAY (CEF needs x11 ozone for them)");
  }
  if (!CefDmabufRing::CanImport()) {
    return no("Gecko's dmabuf support is off (about:support, DMABUF)");
  }
  const char* untested = nullptr;
  if (mode != 1 && !ZenCefRuntime::IsTestedForSharedTextures(&untested)) {
    return no(untested);
  }
  return true;
}

NS_IMETHODIMP
CefBackend::FailSharedFramesForTesting(nsISupports* aView) {
  nsCOMPtr<nsISupports> target = do_QueryInterface(aView);
  for (CefView* view : mViews.Values()) {
    nsCOMPtr<nsISupports> candidate =
        do_QueryInterface(static_cast<nsIZenEngineView*>(view));
    if (candidate == target) {
      SharedFramesFailed(view, "test");
      return NS_OK;
    }
  }
  return NS_ERROR_INVALID_ARG;
}

void CefBackend::SendCreateView(CefView* aView, const nsACString& aURL,
                                bool aWantsShared, uint32_t aFrameRate) {
  uint32_t userContextId = 0;
  bool isPrivate = false;
  if (nsCOMPtr<nsIZenEngineContext> ctx = aView->Context()) {
    ctx->GetUserContextId(&userContextId);
    ctx->GetIsPrivate(&isPrivate);
  }
  // 0xFFFFFFFF: white until the page paints, as in Chromium.
  Send(cefhost::CreateView(aView->Id(), userContextId, isPrivate, aURL,
                           aView->Width(), aView->Height(), aView->Dpr(),
                           aWantsShared, 0xFFFFFFFFu, aFrameRate,
                           aView->ExternalBeginFrame()));
}

bool CefBackend::WantsVsyncFrames() const {
  // Before HELLO_REPLY this is a guess; a host without the capability
  // ignores the view flag and keeps its own timer.
  return !getenv("DHYANA_CEF_NO_VSYNC") &&
         mozilla::Preferences::GetBool("zen.engines.blink.vsync-frames",
                                       true) &&
         MayHaveCapability(cefhost::kCapExternalBeginFrame);
}

void CefBackend::UpdateVsync(uint32_t aViewId, bool aWants) {
  if (!mVsync) {
    if (!aWants) {
      return;
    }
    mVsync = new CefVsync();
    if (mHostReady && (mCapabilities & cefhost::kCapExternalBeginFrame)) {
      mVsync->SetHost(mHost);
    }
  }
  mVsync->SetView(aViewId, aWants);
}

uint32_t CefBackend::RekeyView(CefView* aView) {
  const uint32_t old = aView->Id();
  UpdateVsync(old, false);
  if (mViews.Get(old) == aView) {
    mViews.Remove(old);
  }
  if (mHost) {
    mHost->ForgetView(old);
  }
  const uint32_t id = mNextViewId++;
  mViews.InsertOrUpdate(id, aView);
  return id;
}

void CefBackend::SharedFramesFailed(CefView* aView, const char* aWhy) {
  BACKEND_LOG("view %u: dmabuf frames don't work (%s); using shm from now on",
              aView->Id(), aWhy);
  mSharedBroken = true;
  RefPtr<CefView> view = aView;
  view->RestartWithoutSharedFrames();
}

void CefBackend::ViewClosed(CefView* aView) {
  UpdateVsync(aView->Id(), false);
  if (mViews.Get(aView->Id()) == aView) {
    mViews.Remove(aView->Id());
  }
  if (mHost) {
    mHost->ForgetView(aView->Id());
  }
}

void CefBackend::ViewHidden(CefView* aView) {
  if (mHost) {
    mHost->TrimHiddenView(aView->Id());
  }
}

void CefBackend::OnHostMessage(CefHost* aHost, cefhost::InMessage& aMsg) {
  if (aHost != mHost) {
    return;
  }
  if (aMsg.mKind == Kind::Privacy) {
    RefPtr<CefView> view = mViews.Get(aMsg.mViewId);
    if (nsCOMPtr<nsIZenCefPrivacyDelegate> delegate = mPrivacyDelegate) {
      delegate->OnPrivacyMessage(aMsg.mPrivacyType, view, aMsg.mRequestId,
                                 aMsg.mPrivacyValue, aMsg.mURL);
    }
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
      mHostShared = aMsg.mSharedTextureSupported;
      mCapabilities = aMsg.mCapabilities;
      if (mVsync) {
        // BEGIN_FRAMEs only to a host that said it takes them.
        mVsync->SetHost((mCapabilities & cefhost::kCapExternalBeginFrame)
                            ? mHost.get()
                            : nullptr);
      }
      if (!aMsg.mCefVersion.IsEmpty()) {
        mCefVersion = aMsg.mCefVersion;
      }
      BACKEND_LOG("host %d ready: CEF %s, shared textures %d",
                  int(aHost->Pid()), mCefVersion.get(),
                  int(aMsg.mSharedTextureSupported));
    } else if (aMsg.mKind == Kind::UIEvent) {
      HandleUIEvent(aMsg);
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
  if (mVsync) {
    mVsync->Shutdown();
  }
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
  NotifyHostGone();
}

// nsIZenEngineUIChannel, for what belongs to no view

NS_IMETHODIMP
CefBackend::GetUiSupported(bool* aSupported) {
  *aSupported = MayHaveCapability(cefhost::kCapUI);
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::SendUIMessage(const nsACString& aJSON) {
  NS_ENSURE_TRUE(mHost && MayHaveCapability(cefhost::kCapUI),
                 NS_ERROR_NOT_AVAILABLE);
  NS_ENSURE_TRUE(aJSON.Length() <= cefhost::kMaxUIText, NS_ERROR_INVALID_ARG);
  for (auto& msg : cefhost::UICommand(0, aJSON)) {
    Send(std::move(msg));
  }
  return NS_OK;
}

void CefBackend::HandleUIEvent(const cefhost::InMessage& aMsg) {
  if (mUIText.Length() + aMsg.mUIText.Length() > cefhost::kMaxUIText) {
    mUIText.Truncate();
    return;
  }
  mUIText.Append(aMsg.mUIText);
  if (aMsg.mFlag) {
    return;
  }
  NS_ConvertUTF8toUTF16 json(mUIText);
  mUIText.Truncate();
  if (nsCOMPtr<nsIObserverService> obs = mozilla::services::GetObserverService()) {
    obs->NotifyObservers(nullptr, "zen-engine-ui-message", json.get());
  }
}

// nsIZenCefPrivacy

NS_IMETHODIMP
CefBackend::GetPrivacyDelegate(nsIZenCefPrivacyDelegate** aDelegate) {
  nsCOMPtr<nsIZenCefPrivacyDelegate> delegate = mPrivacyDelegate;
  delegate.forget(aDelegate);
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::SetPrivacyDelegate(nsIZenCefPrivacyDelegate* aDelegate) {
  mPrivacyDelegate = aDelegate;
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::GetPrivacyPolicy(nsACString& aPolicy) {
  aPolicy = mPrivacyPolicy;
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::SetPrivacyPolicy(const nsACString& aPolicy) {
  mPrivacyPolicy = aPolicy;
  if (!aPolicy.IsVoid()) {
    Send(cefhost::Privacy(cefhost::kPrivacyPolicy, 0, 0, aPolicy));
  }
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::GetCanCheckRequests(bool* aCan) {
  *aCan = cefhost::kCefHasRequestChecks;
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::GetCanProtectPrivateWindows(bool* aCan) {
  *aCan = false;
  if (!cefhost::kCefHasPrivateFingerprinting) {
    return NS_OK;
  }
  // gfxFcPlatformFontList::GetVisibilityForFamily has lists of fonts for some
  // distributions. Everywhere else pages see every font, private or not.
  using Device = nsIGfxInfo::FontVisibilityDeviceDetermination;
  Device device = Device::Unassigned;
  nsCOMPtr<nsIGfxInfo> gfxInfo = mozilla::components::GfxInfo::Service();
  NS_ENSURE_TRUE(gfxInfo, NS_ERROR_FAILURE);
  nsresult rv = gfxInfo->GetFontVisibilityDetermination(&device);
  NS_ENSURE_SUCCESS(rv, rv);
  *aCan = device == Device::Linux_Unknown || device == Device::Linux_Fedora_any;
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::GetCanProtectNormalWindows(bool* aCan) {
  *aCan = cefhost::kCefHasNormalWindowFingerprinting;
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::GetCanPartitionCookies(bool* aCan) {
  *aCan = cefhost::kCefCanPartitionCookies;
  return NS_OK;
}

NS_IMETHODIMP
CefBackend::StartHost() { return EnsureHost(); }

NS_IMETHODIMP
CefBackend::SendPrivacyMessage(uint32_t aType, uint32_t aRequestId,
                               uint32_t aValue, const nsACString& aText) {
  Send(cefhost::Privacy(aType, aRequestId, aValue, aText));
  return NS_OK;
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
                (mCapabilities & cefhost::kCapDeviceChooser);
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
