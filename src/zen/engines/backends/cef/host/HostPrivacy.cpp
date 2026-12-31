/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "HostPrivacy.h"

#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

#include <functional>
#include <map>
#include <set>

#include "HostCommon.h"
#include "HostExtensions.h"
#include "HostPolicy.h"
#include "HostStandIns.h"
#include "HostTrackers.h"
#include "HostView.h"
#include "include/base/cef_callback.h"
#include "include/cef_callback.h"
#include "include/cef_cookie.h"
#include "include/cef_devtools_message_observer.h"
#include "include/cef_navigation_entry.h"
#include "include/cef_parser.h"
#include "include/cef_ssl_status.h"
#include "include/cef_task.h"
#include "include/wrapper/cef_closure_task.h"

namespace dhyana {

namespace {

// --- Request checks

// Unanswered checks, by request id. UI thread.
// Called with false to stop the load, and with the URL to load instead, if any.
using NavigationAnswer = std::function<void(bool, const std::string&)>;
HOST_GLOBAL std::map<uint32_t, NavigationAnswer> gChecks;
uint32_t gNextCheck = 0;
bool gStopped = false;

// Whether Gecko may have link tracking parameters to take off this URL.
bool MayStrip(const TrackerRequest& aRequest) {
  return aRequest.url.find('?') != std::string::npos &&
         PolicyIs(
             aRequest.isPrivate ? "strip-queries.private" : "strip-queries",
             "1");
}

// Safe Browsing, and link tracking parameters of main frames.
void CheckNavigation(CefRefPtr<HostView> aView, bool aMainFrame,
                     const TrackerRequest& aRequest, NavigationAnswer aThen) {
  if (gStopped) {
    aThen(false, "");
    return;
  }
  bool strip = aMainFrame && MayStrip(aRequest);
  if (!strip && !PolicyIs("check-navigations", "1")) {
    aThen(true, "");
    return;
  }
  uint32_t id = ++gNextCheck;
  uint32_t value = (aRequest.container & 0xffffff)
                   << DHYANA_NAVIGATION_CONTAINER_SHIFT;
  if (aMainFrame) value |= DHYANA_NAVIGATION_MAIN_FRAME;
  if (strip) value |= DHYANA_NAVIGATION_STRIP;
  if (aRequest.isPrivate) value |= DHYANA_NAVIGATION_PRIVATE;
  // A URL too long for a message is checked by what fits of it.
  std::string url = aRequest.url;
  if (url.size() > 32768) {
    url.resize(32768);
    value &= ~uint32_t(DHYANA_NAVIGATION_STRIP);
  }
  std::string source = aRequest.source;
  if (source.empty() && aRequest.fromPage && aView && aView->Browser()) {
    source = aView->Browser()->GetMainFrame()->GetURL().ToString();
  }
  if (source.size() > 2048) source.resize(2048);
  if (!Msg(DHYANA_MSG_CHECK_NAVIGATION, aRequest.viewId)
           .Struct(DhyanaPrivacy{id, value})
           .Str(source + "\n" + url)
           .Send()) {
    aThen(false, "");
    return;
  }
  gChecks[id] = std::move(aThen);
}

void Check(CefRefPtr<HostView> aView, bool aNavigation, bool aMainFrame,
           TrackerRequest aRequest, CefRefPtr<CefRequest> aCefRequest,
           CefRefPtr<CefFrame> aFrame, StandInSlot aSlot,
           HeldRequestPtr aHeld) {
  // The view may have got its id since: a new window waits for Gecko.
  aRequest.viewId = aView ? aView->Id() : 0;
  auto last = [aHeld](bool aAllow) { aHeld->Finish(aAllow); };
  // The request goes on if there is a stand-in, but only to the Checker's
  // GetResourceHandler.
  bool isFrame = aRequest.kind == DHYANA_TRACKER_KIND_FRAME;
  auto tracker = [last, aFrame, aSlot,
                  isFrame](const TrackerVerdict& aVerdict) {
    if (aVerdict.standIn) {
      *aSlot = aVerdict.standIn;
      RunStandInScript(aFrame, isFrame, *aVerdict.standIn);
    }
    last(aVerdict.allow || aVerdict.standIn);
  };
  if (!aNavigation) {
    CheckTracker(std::move(aRequest), tracker);
    return;
  }
  CheckNavigation(aView, aMainFrame, aRequest,
                  [aMainFrame, aRequest, aCefRequest, last, tracker](
                      bool aAllow, const std::string& aNewUrl) {
                    if (aAllow && !aMainFrame) {
                      CheckTracker(aRequest, tracker);
                      return;
                    }
                    // CEF makes this a redirect, which is checked again.
                    if (aAllow && !aNewUrl.empty()) {
                      aCefRequest->SetURL(aNewUrl);
                    }
                    last(aAllow);
                  });
}

// CEF puts every cookie it finds on a request that has a handler, without
// asking whether third-party cookies are blocked. Chromium adds the ones that
// are allowed itself, but doesn't remove others.
void DropCefCookies(CefRefPtr<CefRequest> aRequest) {
  if (aRequest->GetHeaderByName("Cookie").empty()) return;
  CefRequest::HeaderMap headers;
  aRequest->GetHeaderMap(headers);
  for (auto it = headers.begin(); it != headers.end();) {
    std::string name = it->first.ToString();
    it = strcasecmp(name.c_str(), "cookie") == 0 ? headers.erase(it)
                                                 : std::next(it);
  }
  aRequest->SetHeaderMap(headers);
}

class Checker final : public CefResourceRequestHandler {
 public:
  Checker(CefRefPtr<HostView> aView, bool aNavigation, uint32_t aContainer,
          bool aPrivate)
      : mView(aView),
        mNavigation(aNavigation),
        mContainer(aContainer),
        mPrivate(aPrivate) {}

  void OnResourceRedirect(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>,
                          CefRefPtr<CefRequest> aRequest,
                          CefRefPtr<CefResponse>, CefString& aNewUrl) override {
    if (mView && aRequest->GetResourceType() == RT_MAIN_FRAME) {
      mView->NoteRedirect(aRequest->GetURL().ToString(), aNewUrl.ToString());
    }
  }

  // Called after OnBeforeResourceLoad let the request go on.
  CefRefPtr<CefResourceHandler> GetResourceHandler(
      CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>,
      CefRefPtr<CefRequest> aRequest) override {
    StandInPtr standIn = std::move(*mStandIn);
    mStandIn->reset();
    return standIn ? AnswerWith(standIn, aRequest) : nullptr;
  }

  // Also called again for each redirect target.
  ReturnValue OnBeforeResourceLoad(CefRefPtr<CefBrowser>,
                                   CefRefPtr<CefFrame> aFrame,
                                   CefRefPtr<CefRequest> aRequest,
                                   CefRefPtr<CefCallback> aCallback) override {
    TrackerRequest request = Describe(aRequest, mContainer, mPrivate);
    if (request.url.compare(0, 4, "http") != 0) return RV_CONTINUE;
    bool mainFrame = aRequest->GetResourceType() == RT_MAIN_FRAME;
    if (!mainFrame) DropCefCookies(aRequest);
    if (mainFrame && mView) {
      request.source = mView->TakeRedirectSource(request.url);
      // CEF doesn't say who asks for a page.
      if (request.source.empty()) {
        request.source = aRequest->GetReferrerURL().ToString();
      }
      int type = aRequest->GetTransitionType();
      int core = type & TT_SOURCE_MASK;
      request.fromPage = (core == TT_LINK || core == TT_FORM_SUBMIT) &&
                         !(type & TT_FORWARD_BACK_FLAG);
    }
    if (!mNavigation && (mainFrame || !NeedsTrackerCheck(request))) {
      return RV_CONTINUE;
    }
    CefPostTask(TID_UI,
                base::BindOnce(&Check, mView, mNavigation, mainFrame, request,
                               aRequest, aFrame, mStandIn,
                               std::make_shared<HeldRequest>(aCallback)));
    return RV_CONTINUE_ASYNC;
  }

  static TrackerRequest Describe(CefRefPtr<CefRequest> aRequest,
                                 uint32_t aContainer, bool aPrivate) {
    TrackerRequest request;
    request.container = aContainer;
    request.isPrivate = aPrivate;
    request.url = aRequest->GetURL().ToString();
    cef_resource_type_t type = aRequest->GetResourceType();
    request.isImageOrMedia =
        type == RT_IMAGE || type == RT_FAVICON || type == RT_MEDIA;
    request.kind = type == RT_SCRIPT      ? DHYANA_TRACKER_KIND_SCRIPT
                   : type == RT_XHR       ? DHYANA_TRACKER_KIND_FETCH
                   : type == RT_SUB_FRAME ? DHYANA_TRACKER_KIND_FRAME
                   : type == RT_IMAGE     ? DHYANA_TRACKER_KIND_IMAGE
                                          : DHYANA_TRACKER_KIND_OTHER;
#ifdef CEF_HAS_REQUEST_CHECKS
    request.topOrigin = aRequest->GetTopFrameOrigin().ToString();
#endif
    return request;
  }

 private:
  const CefRefPtr<HostView> mView;
  const bool mNavigation;
  const uint32_t mContainer;
  const bool mPrivate;
  // Written on the UI thread while the request is held, read on the IO thread
  // once it goes on.
  const StandInSlot mStandIn = std::make_shared<StandInPtr>();
  IMPLEMENT_REFCOUNTING(Checker);
};

// --- Clearing data

// Origins visited since the host started, with the last time (ms).
HOST_GLOBAL std::map<std::string, double> gVisited;

double NowMs() {
  struct timespec t;
  clock_gettime(CLOCK_REALTIME, &t);
  return double(t.tv_sec) * 1000 + double(t.tv_nsec) / 1e6;
}

std::string HostOf(const std::string& aOrigin) {
  CefURLParts parts;
  return CefParseURL(aOrigin, parts) ? CefString(&parts.host).ToString() : "";
}

enum : uint32_t {
  kCookies = 1,
  kStorage = 2,
  kCache = 4,
  kAuth = 8,
  kCertExceptions = 16,
};

uint32_t KindsFrom(const std::string& aList) {
  uint32_t kinds = 0;
  std::string list = "," + aList + ",";
  auto has = [&](const char* aName) {
    return list.find(std::string(",") + aName + ",") != std::string::npos;
  };
  if (has("cookies")) kinds |= kCookies;
  if (has("storage")) kinds |= kStorage;
  if (has("cache")) kinds |= kCache;
  if (has("auth")) kinds |= kAuth;
  if (has("certs")) kinds |= kCertExceptions;
  return kinds;
}

// Clears one context. CEF has no API for site storage, so that part goes
// through the DevTools protocol of a blank page made for the purpose.
class ClearJob final : public CefClient,
                       public CefLifeSpanHandler,
                       public CefRenderHandler,
                       public CefDevToolsMessageObserver {
 public:
  ClearJob(uint32_t aRequestId, const std::string& aText)
      : mRequestId(aRequestId),
        mKinds(KindsFrom(TextValue(aText, "kinds"))),
        mSite(TextValue(aText, "site")),
        mFrom(atof(TextValue(aText, "from").c_str())) {
    mContext = RequestContextFor(
        uint32_t(strtoul(TextValue(aText, "context").c_str(), nullptr, 10)),
        TextValue(aText, "private") == "1");
    if (!mSite.empty()) {
      mHosts.insert(mSite);
      mHosts.insert("www." + mSite);
    }
  }

  void Start() {
    if (!mContext) {
      Done(false);
      return;
    }
    CefRefPtr<ClearJob> self = this;
    WhenReady(mContext, [self] { self->Clear(); });
  }

  void Clear() {
    // CEF calls these callbacks without checking for null.
    if (mKinds & kCache) mContext->ClearHttpCache(Step());
    if (mKinds & kAuth) mContext->ClearHttpAuthCredentials(Step());
    if (mKinds & kCertExceptions) mContext->ClearCertificateExceptions(Step());
    if (mKinds & (kAuth | kCertExceptions)) {
      mContext->CloseAllConnections(Step());
    }
    ++mSteps;  // for the rest, which ends in Done()
    // The cookies also say which hosts of the site have been visited.
    if (mKinds & (kCookies | kStorage)) {
      CefRefPtr<CefCookieManager> cookies = mContext->GetCookieManager(nullptr);
      if (!cookies || !cookies->VisitAllCookies(new Visitor(this))) {
        Done(false);
      }
      return;
    }
    ClearStorage();
  }

  // CefClient
  CefRefPtr<CefLifeSpanHandler> GetLifeSpanHandler() override { return this; }
  CefRefPtr<CefRenderHandler> GetRenderHandler() override { return this; }

  // CefRenderHandler
  void GetViewRect(CefRefPtr<CefBrowser>, CefRect& aRect) override {
    aRect = CefRect(0, 0, 1, 1);
  }
  void OnPaint(CefRefPtr<CefBrowser>, PaintElementType, const RectList&,
               const void*, int, int) override {}

  // CefLifeSpanHandler
  void OnAfterCreated(CefRefPtr<CefBrowser> aBrowser) override {
    mBrowser = aBrowser;
    mObserver = aBrowser->GetHost()->AddDevToolsMessageObserver(this);
    // Not from here: a call can fail at once, and the browser can't be closed
    // while CEF is still creating it.
    CefPostTask(TID_UI, base::BindOnce(&ClearJob::ClearEverywhere, this));
  }
  void OnBeforeClose(CefRefPtr<CefBrowser>) override {
    mBrowser = nullptr;
    CountBrowser(-1);
    Done(mOk);
  }

  // CefDevToolsMessageObserver
  void OnDevToolsMethodResult(CefRefPtr<CefBrowser>, int, bool aSuccess,
                              const void* aResult, size_t aSize) override {
    if (!aSuccess) {
      Log(1, "clear data: %s",
          std::string(static_cast<const char*>(aResult), aSize).c_str());
    }
    CefPostTask(TID_UI, base::BindOnce(&ClearJob::Answered, this, aSuccess));
  }

 private:
  class Completion final : public CefCompletionCallback {
   public:
    explicit Completion(CefRefPtr<ClearJob> aJob) : mJob(aJob) {}
    void OnComplete() override {
      CefPostTask(TID_UI, base::BindOnce(&ClearJob::StepDone, mJob));
    }

   private:
    CefRefPtr<ClearJob> mJob;
    IMPLEMENT_REFCOUNTING(Completion);
  };
  CefRefPtr<CefCompletionCallback> Step() {
    ++mSteps;
    return new Completion(this);
  }

  // Deletes matching cookies. CEF drops it when done, or at once if there
  // are none, so its destructor goes on.
  class Visitor final : public CefCookieVisitor {
   public:
    explicit Visitor(CefRefPtr<ClearJob> aJob) : mJob(aJob) {}
    ~Visitor() override {
      CefPostTask(TID_UI, base::BindOnce(&ClearJob::ClearStorage, mJob));
    }
    bool Visit(const CefCookie& aCookie, int, int, bool& aDelete) override {
      std::string host = CefString(&aCookie.domain).ToString();
      if (!host.empty() && host[0] == '.') host.erase(0, 1);
      if (!mJob->mSite.empty() && !mJob->InSite(host)) return true;
      if (mJob->mFrom > 0) {
        CefTime t;
        double ms = 0;
        if (cef_time_from_basetime(aCookie.creation, &t) &&
            cef_time_to_doublet(&t, &ms) && ms * 1000 < mJob->mFrom) {
          return true;
        }
      }
      mJob->mHosts.insert(host);
      aDelete = (mJob->mKinds & kCookies) != 0;
      return true;
    }

   private:
    CefRefPtr<ClearJob> mJob;
    IMPLEMENT_REFCOUNTING(Visitor);
  };

  bool InSite(const std::string& aHost) const {
    return aHost == mSite ||
           (aHost.size() > mSite.size() &&
            aHost.compare(aHost.size() - mSite.size() - 1, std::string::npos,
                          "." + mSite) == 0);
  }

  void ClearStorage() {
    if (!(mKinds & kStorage)) {
      Done(true);
      return;
    }
    CefWindowInfo info;
    info.SetAsWindowless(kNullWindowHandle);
    CountBrowser(1);
    if (!CefBrowserHost::CreateBrowser(info, this, "about:blank",
                                       CefBrowserSettings(), nullptr,
                                       mContext)) {
      CountBrowser(-1);
      Done(false);
    }
  }

  void Send(const std::string& aOrigin) {
    std::string types =
        "file_systems,indexeddb,local_storage,service_workers,cache_storage";
    // Only read by the patched call below.
    if (mFrom > 0) types += ",since=" + std::to_string(int64_t(mFrom));
    // The same: an extension's data goes with the extension.
    if (HasExtensionData()) types += ",keep-extensions";
    CefRefPtr<CefDictionaryValue> params = CefDictionaryValue::Create();
    params->SetString("origin", aOrigin);
    params->SetString("storageTypes", types);
    ++mWaiting;
    if (!mBrowser || !mBrowser->GetHost()->ExecuteDevToolsMethod(
                         0, "Storage.clearDataForOrigin", params)) {
      CefPostTask(TID_UI, base::BindOnce(&ClearJob::Answered, this, false));
    }
  }

  // "*" and "*.site" are our addition to Chromium
  // (patches/cef-clear-site-data.diff). Stock CEF refuses them.
  void ClearEverywhere() { Send(mSite.empty() ? "*" : "*." + mSite); }

  // Stock CEF: the sites we know of, and only what they stored as the page
  // itself, not as a frame in another site.
  void ClearKnownHosts() {
    mByHost = true;
    ++mWaiting;  // until all are sent
    for (const std::string& h : mHosts) {
      Send("https://" + h);
      Send("http://" + h);
    }
    // These have their ports, which cookies don't.
    for (const auto& [origin, last] : gVisited) {
      if (last >= mFrom && (mSite.empty() || InSite(HostOf(origin)))) {
        Send(origin);
      }
    }
    Answered(true);
  }

  void Answered(bool aOk) {
    if (!aOk && !mByHost) {
      --mWaiting;
      ClearKnownHosts();
      return;
    }
    mOk = mOk && aOk;
    if (--mWaiting == 0 && mBrowser) {
      mObserver = nullptr;
      mBrowser->GetHost()->CloseBrowser(true);  // OnBeforeClose answers
    }
  }

  void Done(bool aOk) {
    if (mDone) return;
    mDone = true;
    mOk = mOk && aOk;
    if (!mSteps) mSteps = 1;  // never started
    StepDone();
  }

  void StepDone() {
    if (--mSteps) return;
    Msg(DHYANA_MSG_CLEAR_DATA_DONE, 0)
        .Struct(DhyanaPrivacy{mRequestId, !mOk      ? DHYANA_CLEAR_FAILED
                                          : mByHost ? DHYANA_CLEAR_PARTIAL
                                                    : DHYANA_CLEAR_DONE})
        .Str("")
        .Send();
    mContext = nullptr;
  }

  const uint32_t mRequestId;
  const uint32_t mKinds;
  const std::string mSite;  // empty: every site
  const double mFrom;       // ms since the epoch; 0: all time
  std::set<std::string> mHosts;
  CefRefPtr<CefRequestContext> mContext;
  CefRefPtr<CefBrowser> mBrowser;
  CefRefPtr<CefRegistration> mObserver;
  size_t mWaiting = 0;
  int mSteps = 0;  // clears that haven't finished
  bool mOk = true;
  bool mByHost = false;
  bool mDone = false;
  IMPLEMENT_REFCOUNTING(ClearJob);
};

}  // namespace

void HandlePrivacyMessage(uint32_t aType, const DhyanaPrivacy& aBody,
                          const std::string& aText) {
  switch (aType) {
    case DHYANA_MSG_PRIVACY_POLICY:
      if (!SetPolicy(aText)) {
        // Gecko restarts the host for this. Never go on with the old setting.
        BeginShutdown("a setting changed that Chromium takes at its start");
        return;
      }
      ApplyPolicyToAllContexts();
      UpdateExtensions();
      break;
    case DHYANA_MSG_CLEAR_DATA: {
      CefRefPtr<ClearJob> job = new ClearJob(aBody.requestId, aText);
      job->Start();
      break;
    }
    case DHYANA_MSG_NAVIGATION_VERDICT: {
      auto it = gChecks.find(aBody.requestId);
      if (it == gChecks.end()) return;
      NavigationAnswer then = std::move(it->second);
      gChecks.erase(it);
      if (!aBody.value) Log(1, "navigation %u refused by Gecko", aBody.requestId);
      then(aBody.value != 0, aText);
      break;
    }
    case DHYANA_MSG_TRACKER_VERDICT:
      HandleTrackerVerdict(aBody.requestId, aBody.value, aText);
      break;
    default:
      break;
  }
}

void StopRequestChecks() {
  gStopped = true;
  std::map<uint32_t, NavigationAnswer> checks;
  checks.swap(gChecks);
  for (auto& [id, then] : checks) then(false, "");
  StopTrackerChecks();
}

CefRefPtr<CefResourceRequestHandler> RequestChecker(
    CefRefPtr<HostView> aView, CefRefPtr<CefRequest> aRequest, bool aNavigation,
    uint32_t aContainer, bool aPrivate) {
  // CEF asks again for each redirect. Requests that need no check get no
  // handler, because that costs time.
  if (!aNavigation &&
      (aRequest->GetResourceType() == RT_MAIN_FRAME ||
       !NeedsTrackerCheck(Checker::Describe(aRequest, aContainer, aPrivate)))) {
    return nullptr;
  }
  return new Checker(aView, aNavigation, aContainer, aPrivate);
}

void NoteVisit(const std::string& aUrl) {
  CefURLParts parts;
  if (aUrl.compare(0, 4, "http") != 0 || !CefParseURL(aUrl, parts)) return;
  std::string origin = CefString(&parts.origin).ToString();
  if (!origin.empty() && origin.back() == '/') origin.pop_back();
  gVisited[origin] = NowMs();
}

bool IsForbiddenURL(const std::string& aUrl) {
  size_t start = 0;
  // Chromium lowercases schemes before it gets here.
  for (const char* outer : {"view-source:", "filesystem:"}) {
    if (aUrl.compare(start, strlen(outer), outer) == 0) start += strlen(outer);
  }
  for (const char* scheme : {"file:", "chrome:", "chrome-untrusted:",
                             "devtools:", "chrome-search:"}) {
    if (aUrl.compare(start, strlen(scheme), scheme) == 0) return true;
  }
  return false;
}

void SendSecurityState(uint32_t aViewId, CefRefPtr<CefBrowser> aBrowser,
                       int64_t& aLast) {
  if (!aViewId || !aBrowser) return;
  CefRefPtr<CefNavigationEntry> entry =
      aBrowser->GetHost()->GetVisibleNavigationEntry();
  CefRefPtr<CefSSLStatus> ssl = entry ? entry->GetSSLStatus() : nullptr;
  uint32_t state = 0;
  if (ssl && ssl->IsSecureConnection()) {
    state |= DHYANA_SECURITY_HTTPS;
    // The low 16 bits are errors; higher ones are information (EV and so on).
    if (uint32_t(ssl->GetCertStatus()) & 0xffff) {
      state |= DHYANA_SECURITY_CERT_ERROR;
    }
    if (ssl->GetContentStatus() != SSL_CONTENT_NORMAL_CONTENT) {
      state |= DHYANA_SECURITY_MIXED;
    }
  }
  if (aLast == int64_t(state)) return;
  aLast = state;
  Msg(DHYANA_MSG_SECURITY_STATE, aViewId)
      .Struct(DhyanaPrivacy{0, state})
      .Str("")
      .Send();
}

}  // namespace dhyana
