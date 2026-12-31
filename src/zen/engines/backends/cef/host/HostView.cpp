/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "HostView.h"

#include <math.h>
#include <string.h>

#include <algorithm>
#include <map>
#include <tuple>

#include "../helper/StandInMessages.h"
#include "HostAutofill.h"
#include "HostCommon.h"
#include "HostExtensions.h"
#include "HostKeys.h"
#include "HostMedia.h"
#include "HostPolicy.h"
#include "HostPrivacy.h"
#include "HostStandIns.h"
#include "HostTrackers.h"
#include "include/base/cef_callback.h"
#include "include/cef_app.h"
#include "include/cef_input_event_utils.h"
#include "include/cef_navigation_entry.h"
#include "include/cef_request_context_handler.h"
#include "include/cef_task.h"
#include "include/wrapper/cef_closure_task.h"
#include "include/wrapper/cef_helpers.h"

namespace dhyana {

namespace {

HOST_GLOBAL std::map<uint32_t, CefRefPtr<HostView>> gViews;
// Closed views whose browser is still downloading, by browser id.
HOST_GLOBAL std::map<int, CefRefPtr<HostView>> gLingering;
// Browsers created or being created and not yet closed.
size_t gLiveBrowsers = 0;
bool gShuttingDown = false;

// Request contexts: key = contextId, private flag.
HOST_GLOBAL std::map<std::pair<uint32_t, bool>, CefRefPtr<CefRequestContext>>
    gContexts;

struct PendingRequest {
  uint32_t openerId = 0;
  int popupId = -1;  // -1: OnOpenURLFromTab, no CEF window
  std::string url;
  ViewParams params;
  CefRefPtr<CefRequestContext> context;
  CefRefPtr<HostView> popup;  // the hidden new window, if CEF made one
};
HOST_GLOBAL std::map<uint32_t, PendingRequest> gRequests;
uint32_t gNextRequestId = 0;

// What waits for a context that Chromium is still creating. Its settings can't
// be set before that, and no page may load without them.
HOST_GLOBAL std::map<CefRequestContext*, std::vector<std::function<void()>>>
    gNotReady;

class ContextReady final : public CefRequestContextHandler {
 public:
  ContextReady(uint32_t aId, bool aPrivate) : mId(aId), mPrivate(aPrivate) {}
  void OnRequestContextInitialized(CefRefPtr<CefRequestContext>) override {
    CefRefPtr<CefRequestContext> ctx = std::move(mContext);
    if (!ApplyPolicy(ctx, mPrivate)) {
      BeginShutdown("Chromium refused Zen's privacy settings");
      return;
    }
    ApplyEmePref(ctx);
    std::vector<std::function<void()>> waiting = std::move(gNotReady[ctx.get()]);
    gNotReady.erase(ctx.get());
    for (auto& then : waiting) then();
  }
  // Workers. A view's requests are HostView's; they only get here if it had
  // nothing to check.
  CefRefPtr<CefResourceRequestHandler> GetResourceRequestHandler(
      CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>,
      CefRefPtr<CefRequest> aRequest, bool, bool, const CefString&,
      bool&) override {
    return RequestChecker(nullptr, aRequest, false, mId, mPrivate);
  }
#ifdef CEF_HAS_REQUEST_CHECKS
  // WebSocket and WebTransport, which aren't resource requests.
  cef_return_value_t OnBeforeConnection(CefRefPtr<CefBrowser>,
                                        CefRefPtr<CefFrame>,
                                        const CefString& aUrl,
                                        const CefString& aTopFrameOrigin,
                                        CefRefPtr<CefCallback> aCallback) override {
    TrackerRequest request;
    request.container = mId;
    request.isPrivate = mPrivate;
    request.topOrigin = aTopFrameOrigin.ToString();
    request.url = aUrl.ToString();
    if (!NeedsTrackerCheck(request)) return RV_CONTINUE;
    CefPostTask(TID_UI, base::BindOnce(&CheckConnection, request,
                                       std::make_shared<HeldRequest>(aCallback)));
    return RV_CONTINUE_ASYNC;
  }
#endif
  CefRefPtr<CefRequestContext> mContext;  // as GetContext returned it

 private:
  static void CheckConnection(TrackerRequest aRequest,
                              HeldRequestPtr aHeld) {
    CheckTracker(std::move(aRequest), [aHeld](const TrackerVerdict& aVerdict) {
      aHeld->Finish(aVerdict.allow);
    });
  }

  const uint32_t mId;
  const bool mPrivate;
  IMPLEMENT_REFCOUNTING(ContextReady);
};

// Site settings from Gecko, by (private, origin, type).
HOST_GLOBAL std::map<std::tuple<bool, std::string, int>, int> gSiteSettings;

void ApplySiteSetting(CefRefPtr<CefRequestContext> aContext,
                      const std::string& aUrl, int aType, int aValue) {
#if CEF_API_ADDED(14000)
  if (aType == CEF_CONTENT_SETTING_TYPE_GEOLOCATION_WITH_OPTIONS) {
    // Not a content setting: SetContentSetting would crash the process. Its
    // value is a PermissionOption (1 allowed, 2 denied) for each accuracy.
    CefRefPtr<CefValue> value;  // none: removes it
    if (aValue == CEF_CONTENT_SETTING_VALUE_ALLOW ||
        aValue == CEF_CONTENT_SETTING_VALUE_BLOCK) {
      int option = aValue == CEF_CONTENT_SETTING_VALUE_ALLOW ? 1 : 2;
      CefRefPtr<CefDictionaryValue> options = CefDictionaryValue::Create();
      options->SetInt("approximate", option);
      options->SetInt("precise", option);
      value = CefValue::Create();
      value->SetDictionary(options);
    }
    aContext->SetWebsiteSetting(aUrl, aUrl, cef_content_setting_types_t(aType),
                                value);
    return;
  }
#endif
  aContext->SetContentSetting(aUrl, aUrl, cef_content_setting_types_t(aType),
                              cef_content_setting_values_t(aValue));
}

CefRefPtr<CefRequestContext> GetContext(uint32_t aId, bool aPrivate) {
  auto key = std::make_pair(aId, aPrivate);
  auto it = gContexts.find(key);
  if (it != gContexts.end()) return it->second;
  CefRefPtr<CefRequestContext> ctx;
  CefRefPtr<ContextReady> ready = new ContextReady(aId, aPrivate);
  if (aId == 0 && !aPrivate) {
    // The global context's cache_path is <root>/ctx-0 (see main()).
    ctx = CefRequestContext::CreateContext(
        CefRequestContext::GetGlobalContext(), ready);
  } else {
    CefRequestContextSettings s;
    if (!aPrivate) {
      std::string path = gConfig.rootCache + "/ctx-" + std::to_string(aId);
      CefString(&s.cache_path) = path;
    }
    // An empty cache_path keeps everything in memory.
    ctx = CefRequestContext::CreateContext(s, ready);
  }
  gContexts[key] = ctx;
  if (ctx) {
    gNotReady[ctx.get()];
    ready->mContext = ctx;
    WhenReady(ctx, [ctx, aPrivate] {
      for (auto& [site, value] : gSiteSettings) {
        auto& [forPrivate, url, type] = site;
        if (forPrivate == aPrivate) ApplySiteSetting(ctx, url, type, value);
      }
      WatchExtensions(ctx);
    });
  }
  return ctx;
}

const char* DispositionName(cef_window_open_disposition_t d) {
  switch (d) {
    case CEF_WOD_CURRENT_TAB: return "current-tab";
    case CEF_WOD_SINGLETON_TAB: return "singleton-tab";
    case CEF_WOD_NEW_FOREGROUND_TAB: return "new-foreground-tab";
    case CEF_WOD_NEW_BACKGROUND_TAB: return "new-background-tab";
    case CEF_WOD_NEW_POPUP: return "new-popup";
    case CEF_WOD_NEW_WINDOW: return "new-window";
    case CEF_WOD_SAVE_TO_DISK: return "save-to-disk";
    case CEF_WOD_OFF_THE_RECORD: return "off-the-record";
    case CEF_WOD_IGNORE_ACTION: return "ignore-action";
    case CEF_WOD_SWITCH_TO_TAB: return "switch-to-tab";
    case CEF_WOD_NEW_PICTURE_IN_PICTURE: return "new-picture-in-picture";
    default: return "unknown";
  }
}

const char* CursorName(cef_cursor_type_t t) {
  switch (t) {
    case CT_CROSS: return "crosshair";
    case CT_HAND: return "pointer";
    case CT_IBEAM: return "text";
    case CT_WAIT: return "wait";
    case CT_HELP: return "help";
    case CT_EASTRESIZE: return "e-resize";
    case CT_NORTHRESIZE: return "n-resize";
    case CT_NORTHEASTRESIZE: return "ne-resize";
    case CT_NORTHWESTRESIZE: return "nw-resize";
    case CT_SOUTHRESIZE: return "s-resize";
    case CT_SOUTHEASTRESIZE: return "se-resize";
    case CT_SOUTHWESTRESIZE: return "sw-resize";
    case CT_WESTRESIZE: return "w-resize";
    case CT_NORTHSOUTHRESIZE: return "ns-resize";
    case CT_EASTWESTRESIZE: return "ew-resize";
    case CT_NORTHEASTSOUTHWESTRESIZE: return "nesw-resize";
    case CT_NORTHWESTSOUTHEASTRESIZE: return "nwse-resize";
    case CT_COLUMNRESIZE: return "col-resize";
    case CT_ROWRESIZE: return "row-resize";
    case CT_MIDDLEPANNING:
    case CT_EASTPANNING:
    case CT_NORTHPANNING:
    case CT_NORTHEASTPANNING:
    case CT_NORTHWESTPANNING:
    case CT_SOUTHPANNING:
    case CT_SOUTHEASTPANNING:
    case CT_SOUTHWESTPANNING:
    case CT_WESTPANNING:
      return "all-scroll";
    case CT_MOVE: return "move";
    case CT_VERTICALTEXT: return "vertical-text";
    case CT_CELL: return "cell";
    case CT_CONTEXTMENU: return "context-menu";
    case CT_ALIAS: return "alias";
    case CT_PROGRESS: return "progress";
    case CT_NODROP: return "no-drop";
    case CT_COPY: return "copy";
    case CT_NONE: return "none";
    case CT_NOTALLOWED: return "not-allowed";
    case CT_ZOOMIN: return "zoom-in";
    case CT_ZOOMOUT: return "zoom-out";
    case CT_GRAB: return "grab";
    case CT_GRABBING: return "grabbing";
    default: return "default";
  }
}

std::vector<IRect> ToRects(const CefRenderHandler::RectList& aList) {
  std::vector<IRect> out;
  out.reserve(aList.size());
  for (const CefRect& r : aList) out.push_back(IRect{r.x, r.y, r.width, r.height});
  return out;
}

bool StartsWith(const std::string& s, const char* p) {
  return s.compare(0, strlen(p), p) == 0;
}
bool EndsWith(const std::string& s, const char* p) {
  size_t n = strlen(p);
  return s.size() >= n && s.compare(s.size() - n, n, p) == 0;
}

// Chromium's pixels per wheel line (ui/events: kScrollbarPixelsPerLine).
constexpr double kPixelsPerLine = 40.0;

// A private context lives only while a view uses it, so a later private
// window starts empty (like Gecko's private browsing). Dropping our reference
// is enough: CEF keeps it alive for browsers still closing.
void ReleasePrivateContext(HostView* aClosing, const ViewParams& aParams,
                           CefRefPtr<CefRequestContext> aContext) {
  if (!aParams.isPrivate || !aContext) return;
  for (auto& [id, v] : gViews) {
    if (v.get() != aClosing && v->Context() == aContext) return;
  }
  for (auto& [id, r] : gRequests) {
    if (r.context == aContext && r.popup.get() != aClosing) return;
  }
  UnwatchExtensions(aContext);
  gContexts.erase(std::make_pair(aParams.contextId, true));
  ForgetPrivateTrackers();
  Log(1, "dropped private context %u", aParams.contextId);
}

void MaybeFinishShutdown() {
  if (gShuttingDown && gLiveBrowsers == 0) {
    Log(1, "all browsers closed");
    CefQuitMessageLoop();
  }
}

}  // namespace

// ---------------------------------------------------------------------------
// Registry

CefRefPtr<HostView> FindView(uint32_t aViewId) {
  auto it = gViews.find(aViewId);
  return it == gViews.end() ? nullptr : it->second;
}

void ForEachView(const std::function<void(HostView*)>& aThen) {
  auto views = gViews;  // aThen may close some
  for (auto& [id, view] : views) aThen(view.get());
}

void CreateView(uint32_t aViewId, const ViewParams& aParams,
                const std::string& aUrl) {
  if (!aViewId || gShuttingDown) return;
  if (gViews.count(aViewId)) {
    Log(0, "CreateView: view %u exists", aViewId);
    return;
  }
  CefRefPtr<HostView> view = new HostView(aViewId, aParams);
  gViews[aViewId] = view;
  CefRefPtr<CefRequestContext> context =
      GetContext(aParams.contextId, aParams.isPrivate);
  WhenReady(context, [view, aUrl, context] { view->Create(aUrl, context); });
}

void CloseView(uint32_t aViewId) {
  auto it = gViews.find(aViewId);
  if (it == gViews.end()) return;
  CefRefPtr<HostView> view = it->second;
  gViews.erase(it);
  view->Close();
}

void CloseAllViews() {
  gShuttingDown = true;
  std::map<uint32_t, CefRefPtr<HostView>> views;
  views.swap(gViews);
  for (auto& [id, view] : views) view->Close();
  std::map<int, CefRefPtr<HostView>> lingering;
  lingering.swap(gLingering);
  for (auto& [id, view] : lingering) {
    if (view->Browser()) view->Browser()->GetHost()->CloseBrowser(true);
  }
  std::map<uint32_t, PendingRequest> requests;
  requests.swap(gRequests);
  for (auto& [id, req] : requests) {
    if (req.popup) req.popup->Close();
  }
  MaybeFinishShutdown();
}

size_t LiveBrowserCount() { return gLiveBrowsers; }

void CountBrowser(int aDelta) {
  gLiveBrowsers += aDelta;
  if (aDelta < 0) MaybeFinishShutdown();
}

CefRefPtr<CefRequestContext> RequestContextFor(uint32_t aId, bool aPrivate) {
  return GetContext(aId, aPrivate);
}

void WhenReady(CefRefPtr<CefRequestContext> aContext,
               std::function<void()> aThen) {
  auto it = gNotReady.find(aContext.get());
  if (it != gNotReady.end()) {
    it->second.push_back(std::move(aThen));
  } else {
    aThen();
  }
}

namespace {
#ifdef CEF_HAS_WINDOW_NOISE_EXCEPTIONS
// Sites without canvas noise. A renderer process gets them as a switch, but
// Chromium starts some in advance, before the policy last changed: so each
// change also goes to every frame, since some have processes of their own, and
// to new browsers and frames.
int gNoisePolicy = 0;

void FillNoiseExceptions(CefRefPtr<CefListValue> aList, bool aPrivate) {
  aList->SetString(0, PolicyValue(aPrivate ? "noise-exceptions.private"
                                           : "noise-exceptions"));
  aList->SetInt(1, gNoisePolicy);
}

void SendNoiseExceptions(CefRefPtr<CefFrame> aFrame, bool aPrivate) {
  if (!aFrame || !aFrame->IsValid()) return;
  CefRefPtr<CefProcessMessage> message =
      CefProcessMessage::Create(kNoiseExceptionsMessage);
  FillNoiseExceptions(message->GetArgumentList(), aPrivate);
  aFrame->SendProcessMessage(PID_RENDERER, message);
}
#endif

CefRefPtr<CefDictionaryValue> BrowserInfo(bool aPrivate) {
  CefRefPtr<CefDictionaryValue> info = CefDictionaryValue::Create();
#ifdef CEF_HAS_WINDOW_NOISE_EXCEPTIONS
  CefRefPtr<CefListValue> list = CefListValue::Create();
  FillNoiseExceptions(list, aPrivate);
  info->SetList(kNoiseExceptionsMessage, list);
#endif
  return info;
}
}  // namespace

void ApplyPolicyToAllContexts() {
#ifdef CEF_HAS_WINDOW_NOISE_EXCEPTIONS
  ++gNoisePolicy;
  for (auto& [id, view] : gViews) {
    if (!view->HasBrowser()) continue;
    std::vector<CefString> frames;
    view->Browser()->GetFrameIdentifiers(frames);
    for (const CefString& frame : frames) {
      SendNoiseExceptions(view->Browser()->GetFrameByIdentifier(frame),
                          view->IsPrivate());
    }
  }
#endif
  bool ok = ApplyPolicy(nullptr, false);
  for (auto& [key, ctx] : gContexts) {
    // The others get it when they are ready.
    if (!gNotReady.count(ctx.get())) ok = ApplyPolicy(ctx, key.second) && ok;
  }
  if (!ok) BeginShutdown("Chromium refused Zen's privacy settings");
}

bool FindContext(CefRefPtr<CefRequestContext> aContext, uint32_t& aId,
                 bool& aPrivate) {
  for (auto& [key, ctx] : gContexts) {
    if (aContext && ctx->IsSame(aContext)) {
      aId = key.first;
      aPrivate = key.second;
      return true;
    }
  }
  return false;
}

void SetSiteSetting(bool aPrivate, const std::string& aUrl, int aType,
                    int aValue) {
  gSiteSettings[{aPrivate, aUrl, aType}] = aValue;
  for (auto& [key, ctx] : gContexts) {
    // The others get it when they are ready.
    if (key.second == aPrivate && !gNotReady.count(ctx.get())) {
      ApplySiteSetting(ctx, aUrl, aType, aValue);
    }
  }
}

void CloseIfLingering(int aBrowserId) {
  auto it = gLingering.find(aBrowserId);
  if (it == gLingering.end() || HasActiveDownloads(aBrowserId)) return;
  CefRefPtr<HostView> view = it->second;
  gLingering.erase(it);
  Log(1, "browser %d: downloads finished, closing", aBrowserId);
  if (view->Browser()) view->Browser()->GetHost()->CloseBrowser(true);
}

void HandleNewWindowReply(uint32_t aOpenerId,
                          const DhyanaNewWindowReply& aReply) {
  auto it = gRequests.find(aReply.requestId);
  if (it == gRequests.end()) {
    // The new window (or its opener) went away before Gecko answered.
    if (aReply.allow && aReply.newViewId && !gViews.count(aReply.newViewId)) {
      Msg(DHYANA_MSG_VIEW_CLOSED, aReply.newViewId).Send();
    }
    return;
  }
  PendingRequest req = std::move(it->second);
  gRequests.erase(it);
  if (!aReply.allow) {
    if (req.popup) req.popup->Adopt(0);
    return;
  }
  if (aReply.newViewId) {
    if (gViews.count(aReply.newViewId)) {
      Log(0, "NewWindowReply: view %u exists", aReply.newViewId);
      if (req.popup) req.popup->Adopt(0);
      return;
    }
    if (req.popup) {
      gViews[aReply.newViewId] = req.popup;
      req.popup->Adopt(aReply.newViewId);
    } else {
      // No CEF window to adopt (OnOpenURLFromTab, or creation was aborted):
      // a fresh browser in the opener's context.
      CefRefPtr<HostView> view = new HostView(aReply.newViewId, req.params);
      gViews[aReply.newViewId] = view;
      view->Create(req.url, req.context);
    }
    return;
  }
  // Open in the opener's own view.
  if (req.popup) req.popup->Adopt(0);
  if (CefRefPtr<HostView> opener = FindView(aOpenerId ? aOpenerId : req.openerId)) {
    opener->LoadURL(req.url);
  }
}

// ---------------------------------------------------------------------------
// HostView

HostView::HostView(uint32_t aViewId, const ViewParams& aParams)
    : mViewId(aViewId),
      mUI(new HostUI(this)),
      mParams(aParams),
      mShm{{aViewId, DHYANA_LAYER_MAIN}, {aViewId, DHYANA_LAYER_POPUP}},
      mDmabuf{{aViewId, DHYANA_LAYER_MAIN}, {aViewId, DHYANA_LAYER_POPUP}},
      mPip(aViewId, DHYANA_LAYER_PIP),
      mArtwork(aViewId, DHYANA_LAYER_ARTWORK) {
  mShared = aParams.wantsShared && gConfig.sharedTextureSupported;
}

namespace {
void FillSettings(CefBrowserSettings& aSettings, const ViewParams& aParams) {
  uint32_t rate = aParams.frameRate ? aParams.frameRate : 60;
  aSettings.windowless_frame_rate = int(rate > 240 ? 240 : rate);
  // Copying needs a click or key press, as in Firefox.
  aSettings.javascript_access_clipboard = STATE_DISABLED;
  uint32_t c = aParams.backgroundRGBA;
  // 0xRRGGBBAA -> cef_color_t 0xAARRGGBB
  aSettings.background_color = (c >> 8) | ((c & 0xff) << 24);
}
}  // namespace

bool HostView::Create(const std::string& aUrl,
                      CefRefPtr<CefRequestContext> aContext) {
  mContext = aContext;
  CefWindowInfo info;
  info.SetAsWindowless(kNullWindowHandle);
  info.shared_texture_enabled = mShared;
  info.external_begin_frame_enabled = mParams.externalBeginFrame;
  CefBrowserSettings settings;
  FillSettings(settings, mParams);
  ++gLiveBrowsers;
  if (!CefBrowserHost::CreateBrowser(info, this, aUrl, settings,
                                     BrowserInfo(IsPrivate()), aContext)) {
    --gLiveBrowsers;
    Log(0, "CreateBrowser failed for view %u", mViewId);
    return false;
  }
  return true;
}

void HostView::ShowDevTools(const DhyanaShowDevTools& aMsg) {
  if (!Live()) return;
#ifndef CEF_HAS_OSR_DEVTOOLS
  // Not advertised (see HELLO_REPLY): refuse rather than open a CEF window.
  Log(0, "view %u: ShowDevTools needs a CEF with CEF_HAS_OSR_DEVTOOLS", mViewId);
  Msg(DHYANA_MSG_VIEW_CLOSED, aMsg.devtoolsViewId).Send();
  return;
#endif
  CefPoint point;
  bool hasPoint = aMsg.inspectX >= 0 && aMsg.inspectY >= 0;
  if (hasPoint) point = CefPoint(int(lround(aMsg.inspectX)), int(lround(aMsg.inspectY)));
  CefRefPtr<HostView> open = mDevToolsId ? FindView(mDevToolsId) : nullptr;
  if (open && mBrowser) {
    // Focus it and inspect the new point; the window info etc. are ignored.
    Log(1, "view %u: DevTools %u already open%s", mViewId, mDevToolsId,
        hasPoint ? ", inspecting" : "");
    mBrowser->GetHost()->ShowDevTools(CefWindowInfo(), nullptr,
                                      CefBrowserSettings(), point);
    return;
  }
  uint32_t id = aMsg.devtoolsViewId;
  if (!id || gViews.count(id) || !mBrowser || gShuttingDown) {
    Log(0, "view %u: can't open DevTools as view %u", mViewId, id);
    if (id && !gViews.count(id)) Msg(DHYANA_MSG_VIEW_CLOSED, id).Send();
    return;
  }
  ViewParams p = mParams;
  if (aMsg.cssWidth > 0 && aMsg.cssHeight > 0) {
    p.cssWidth = aMsg.cssWidth;
    p.cssHeight = aMsg.cssHeight;
  }
  if (aMsg.devicePixelRatio > 0) p.dpr = aMsg.devicePixelRatio;
  p.wantsShared = aMsg.wantsShared != 0;
  p.frameRate = aMsg.frameRate;
  p.backgroundRGBA = 0xFFFFFFFF;
  // Gecko drives only the views it created with the flag; DevTools keeps
  // CEF's own timer.
  p.externalBeginFrame = false;
  CefRefPtr<HostView> dev = new HostView(id, p);
  dev->mContext = mContext;  // same (possibly in-memory) request context
  dev->mInspectedId = mViewId;
  gViews[id] = dev;
  mDevToolsId = id;

  CefWindowInfo info;
  info.SetAsWindowless(kNullWindowHandle);
  info.shared_texture_enabled = dev->mShared;
  CefBrowserSettings settings;
  FillSettings(settings, p);
  ++gLiveBrowsers;
  Log(1, "view %u: opening DevTools as view %u%s", mViewId, id,
      hasPoint ? " (inspect)" : "");
  mBrowser->GetHost()->ShowDevTools(info, dev, settings, point);
}

void HostView::CloseDevTools() {
  if (!mDevToolsId) return;
  if (mBrowser) mBrowser->GetHost()->CloseDevTools();
  // VIEW_CLOSED follows from the DevTools view's OnBeforeClose.
}

void HostView::ShowDevToolsPanel(const std::string& aPanel) {
  CefRefPtr<HostView> dev = mDevToolsId ? FindView(mDevToolsId) : nullptr;
  if (!dev || !dev->mBrowser || aPanel.empty() ||
      aPanel.find_first_not_of("abcdefghijklmnopqrstuvwxyz_-") !=
          std::string::npos) {
    return;
  }
  // What Chromium's own menu items call. The first frame can come before the
  // page is ready for it.
  dev->mBrowser->GetMainFrame()->ExecuteJavaScript(
      "(function show(tries) {"
      "  if (window.DevToolsAPI && window.InspectorFrontendAPI) {"
      "    DevToolsAPI.showPanel('" + aPanel + "');"
      "  } else if (tries) {"
      "    setTimeout(show, 50, tries - 1);"
      "  }"
      "})(200)",
      CefString(), 0);
}

void HostView::SetAccessibility(bool aOn) {
  // Gecko asks after VIEW_CREATED, so the browser exists.
  if (aOn && Live()) {
    mAccessibility->Enable(mBrowser, mViewId);
  } else {
    mAccessibility->Disable();
  }
}

void HostView::SetCaretBrowsing(bool aOn) {
  // Chromium keeps this per profile: it applies to the whole context.
  if (!mBrowser) return;
  auto prefs = mBrowser->GetHost()->GetRequestContext();
  CefRefPtr<CefValue> value = CefValue::Create();
  value->SetBool(aOn);
  CefString error;
  if (!prefs->SetPreference("settings.a11y.caretbrowsing.enabled", value, error)) {
    Log(0, "view %u: caret browsing: %s", mViewId, error.ToString().c_str());
  }
}

void HostView::SetPendingWindow(uint32_t aRequestId,
                                CefRefPtr<CefRequestContext> aCtx) {
  mPendingRequestId = aRequestId;
  mContext = aCtx;
  mActive = false;
}

void HostView::Adopt(uint32_t aViewId) {
  if (!mBrowser) {
    mAdoptAs = aViewId;  // applied in OnAfterCreated
    if (!aViewId) mCloseRequested = true;
    return;
  }
  mPendingRequestId = 0;
  if (!aViewId) {
    Close();
    return;
  }
  mViewId = aViewId;
  for (int i = 0; i < 2; ++i) {
    mShm[i].SetViewId(aViewId);
    mDmabuf[i].SetViewId(aViewId);
  }
  mPip.SetViewId(aViewId);
  mArtwork.SetViewId(aViewId);
  Msg(DHYANA_MSG_VIEW_CREATED, mViewId).Send();
  mActive = true;
  auto host = mBrowser->GetHost();
  host->WasHidden(false);
  host->Invalidate(PET_VIEW);
  // Replay what Gecko missed while the window was waiting.
  std::string url = mBrowser->GetMainFrame()->GetURL();
  if (!url.empty()) {
    mLastUrl = url;
    Msg(DHYANA_MSG_URL_CHANGED, mViewId).Struct(DhyanaUrlChanged{0}).Str(url).Send();
  }
  DhyanaLoadingState ls{uint32_t(mBrowser->IsLoading()),
                        uint32_t(mBrowser->CanGoBack()),
                        uint32_t(mBrowser->CanGoForward())};
  Msg(DHYANA_MSG_LOADING_STATE, mViewId).Struct(ls).Send();
  if (!mLastTitle.empty()) {
    Msg(DHYANA_MSG_TITLE_CHANGED, mViewId).Str(mLastTitle).Send();
  }
  mLastHistory.clear();
  SendHistory();
  RescanAutofill(*this);
}

bool HostView::OnProcessMessageReceived(CefRefPtr<CefBrowser>,
                                        CefRefPtr<CefFrame> aFrame,
                                        CefProcessId aSource,
                                        CefRefPtr<CefProcessMessage> aMessage) {
  if (HandleAutofillMessage(*this, aFrame, aSource, aMessage)) return true;
  if (!Live() || mInspectedId) return false;
  if (mUI->NavigationMessage(aFrame, aSource, aMessage)) return true;
  if (HandleStandInMessage(*this, aFrame, aSource, aMessage)) return true;
  return HandleMediaProcessMessage(mViewId, aFrame, aMessage);
}

void HostView::Close() {
  mAccessibility->Disable();
  // New windows this view opened and Gecko hasn't answered for yet.
  if (mViewId) {
    std::vector<CefRefPtr<HostView>> orphans;
    for (auto it = gRequests.begin(); it != gRequests.end();) {
      if (it->second.openerId == mViewId) {
        if (it->second.popup) orphans.push_back(it->second.popup);
        it = gRequests.erase(it);
      } else {
        ++it;
      }
    }
    for (auto& popup : orphans) popup->Adopt(0);
  }
  CancelContextMenu(false, "closed");
  mChooser.Drop(false, "closed");
  mUI->Drop(false, "closed");
  if (mViewId) ForgetUICommands(mViewId);
  mCloseRequested = true;
  for (int i = 0; i < 2; ++i) {
    mShm[i].Release();
    mDmabuf[i].Release();
    mPip.Release();
    mArtwork.Release();
  }
  if (!mBrowser) return;
  int browserId = mBrowser->GetIdentifier();
  if (!gShuttingDown && HasActiveDownloads(browserId)) {
    // CEF reports nothing on downloads whose browser is gone, so it stays,
    // hidden, muted and without the page, until they finish.
    Log(1, "view %u closed, browser %d keeps downloading", mViewId, browserId);
    gLingering[browserId] = this;
    mBrowser->GetHost()->WasHidden(true);
    mBrowser->GetHost()->SetAudioMuted(true);
    mBrowser->GetMainFrame()->LoadURL("about:blank");
    return;
  }
  mBrowser->GetHost()->CloseBrowser(true);
}

DownloadOrigin HostView::DownloadsFrom() const {
  bool blank = mLastUrl.empty() || mLastUrl == "about:blank";
  return DownloadOrigin{Live() ? mViewId : 0, mParams.contextId,
                        mParams.isPrivate, blank, mLastUrl};
}

int HostView::DeviceW() const {
  return int(lround(mParams.cssWidth * mParams.dpr));
}
int HostView::DeviceH() const {
  return int(lround(mParams.cssHeight * mParams.dpr));
}

void HostView::LoadURL(const std::string& aUrl) {
  if (!mBrowser) {
    mPendingLoad = aUrl;
    return;
  }
  mUI->Navigating();
  mBrowser->GetMainFrame()->LoadURL(aUrl);
}
void HostView::GoBack() {
  mUI->Navigating();
  if (mBrowser) mBrowser->GoBack();
}
void HostView::GoForward() {
  mUI->Navigating();
  if (mBrowser) mBrowser->GoForward();
}
void HostView::Stop() {
  if (mBrowser) mBrowser->StopLoad();
}
void HostView::Reload(bool aBypassCache) {
  if (!mBrowser) return;
  mUI->Navigating();
  if (aBypassCache) {
    mBrowser->ReloadIgnoreCache();
  } else {
    mBrowser->Reload();
  }
}

void HostView::SetSize(double aW, double aH, double aDpr) {
  if (!(aW > 0) || !(aH > 0) || !(aDpr > 0)) return;
  bool dprChanged = aDpr != mParams.dpr;
  mParams.cssWidth = aW;
  mParams.cssHeight = aH;
  mParams.dpr = aDpr;
  if (!mBrowser) return;
  auto host = mBrowser->GetHost();
  if (dprChanged) host->NotifyScreenInfoChanged();
  host->WasResized();
}

void HostView::SetCaptureHeight(int aHeight) {
  mCapturing = true;
  mCaptureHeight = aHeight;
  if (mBrowser) mBrowser->GetHost()->WasResized();
}

void HostView::EndCapture() {
  if (!mCapturing) return;
  mCapturing = false;
  if (mCaptureHeight) SetCaptureHeight(0);
  mCapturing = false;
  if (mBrowser) mBrowser->GetHost()->Invalidate(PET_VIEW);
}

void HostView::SizeToContent(int aMaxWidth, int aMaxHeight) {
  // Chromium's own limits for popups.
  mMaxAutoSize = CefSize(std::clamp(aMaxWidth, 25, 800),
                         std::clamp(aMaxHeight, 25, 600));
  if (mBrowser) {
    mBrowser->GetHost()->SetAutoResizeEnabled(true, CefSize(25, 25),
                                              mMaxAutoSize);
  }
}

bool HostView::OnAutoResize(CefRefPtr<CefBrowser>, const CefSize& aSize) {
  if (mMaxAutoSize.IsEmpty()) return false;
  UIDict body = CefDictionaryValue::Create();
  body->SetInt("width", std::min(aSize.width, mMaxAutoSize.width));
  body->SetInt("height", std::min(aSize.height, mMaxAutoSize.height));
  if (Live()) SendUI(mViewId, "extensionPopupSize", body);
  return true;
}

void HostView::SetActive(bool aActive) {
  mActive = aActive;
  if (!aActive) {
    CancelContextMenu(true, "hidden");
    // Free the frame buffers of a hidden view; Gecko keeps showing its last
    // frame from its own fds. The next Paint sets up a new generation, and
    // late acks for the old one are ignored.
    for (auto& layer : mDmabuf) layer.Release();
    for (auto& layer : mShm) layer.Release();
  }
  if (mBrowser && !mPendingRequestId) mBrowser->GetHost()->WasHidden(!aActive);
}

void HostView::BeginFrame() {
  // Ignored for views CEF drives itself, and before the browser exists.
  if (mBrowser && mParams.externalBeginFrame) {
    mBrowser->GetHost()->SendExternalBeginFrame();
  }
}

void HostView::SetFrameRate(uint32_t aRate) {
  mParams.frameRate = aRate < 1 ? 1 : aRate > 240 ? 240 : aRate;
  // Still CEF's rate cap and BeginFrame interval with external begin frames.
  if (mBrowser) mBrowser->GetHost()->SetWindowlessFrameRate(int(mParams.frameRate));
}

void HostView::SetFocus(bool aFocused) {
  mFocused = aFocused;
  if (mBrowser) mBrowser->GetHost()->SetFocus(aFocused);
}

void HostView::SetZoom(double aFactor) {
  if (!(aFactor > 0)) return;
  double level = log(aFactor) / log(1.2);
  if (!mBrowser) {
    mPendingZoom = level;
    mHasPendingZoom = true;
    return;
  }
  mBrowser->GetHost()->SetZoomLevel(level);
}

void HostView::SetMuted(bool aMuted) {
  if (!mBrowser) {
    mPendingMuted = aMuted;
    return;
  }
  mBrowser->GetHost()->SetAudioMuted(aMuted);
}

uint32_t HostView::CefModifiers(uint32_t aDom) const {
  uint32_t m = 0;
  if (aDom & DHYANA_MOD_SHIFT) m |= EVENTFLAG_SHIFT_DOWN;
  if (aDom & DHYANA_MOD_CONTROL) m |= EVENTFLAG_CONTROL_DOWN;
  if (aDom & DHYANA_MOD_ALT) m |= EVENTFLAG_ALT_DOWN;
  if (aDom & DHYANA_MOD_META) m |= EVENTFLAG_COMMAND_DOWN;
  if (aDom & DHYANA_MOD_CAPSLOCK) m |= EVENTFLAG_CAPS_LOCK_ON;
  return m;
}

void HostView::Mouse(const DhyanaMouse& aMouse) {
  if (!mBrowser) return;
  auto host = mBrowser->GetHost();
  CefMouseEvent e;
  e.x = int(lround(aMouse.x));
  e.y = int(lround(aMouse.y));
  uint32_t flag = 0;
  CefBrowserHost::MouseButtonType type = MBT_LEFT;
  switch (aMouse.button) {
    case DHYANA_BUTTON_LEFT:
      flag = EVENTFLAG_LEFT_MOUSE_BUTTON;
      type = MBT_LEFT;
      break;
    case DHYANA_BUTTON_MIDDLE:
      flag = EVENTFLAG_MIDDLE_MOUSE_BUTTON;
      type = MBT_MIDDLE;
      break;
    case DHYANA_BUTTON_RIGHT:
      flag = EVENTFLAG_RIGHT_MOUSE_BUTTON;
      type = MBT_RIGHT;
      break;
    default:
      break;
  }
  int clicks = aMouse.clickCount > 0 ? aMouse.clickCount : 1;
  switch (aMouse.type) {
    case DHYANA_MOUSE_DOWN:
      if (!flag) return;
      mButtons |= flag;
      e.modifiers = CefModifiers(aMouse.modifiers) | mButtons;
      host->SendMouseClickEvent(e, type, false, clicks);
      break;
    case DHYANA_MOUSE_UP:
      if (!flag) {
        // DOM buttons 3 and 4 are back / forward.
        if (aMouse.button == 3) GoBack();
        if (aMouse.button == 4) GoForward();
        return;
      }
      e.modifiers = CefModifiers(aMouse.modifiers) | mButtons;
      mButtons &= ~flag;
      host->SendMouseClickEvent(e, type, true, clicks);
      break;
    case DHYANA_MOUSE_MOVE:
    case DHYANA_MOUSE_ENTER:
      e.modifiers = CefModifiers(aMouse.modifiers) | mButtons;
      host->SendMouseMoveEvent(e, false);
      break;
    case DHYANA_MOUSE_LEAVE:
      e.modifiers = CefModifiers(aMouse.modifiers) | mButtons;
      host->SendMouseMoveEvent(e, true);
      break;
  }
}

void HostView::Wheel(const DhyanaWheel& aWheel) {
  if (!mBrowser) return;
  CefMouseEvent e;
  e.x = int(lround(aWheel.x));
  e.y = int(lround(aWheel.y));
  e.modifiers = CefModifiers(aWheel.modifiers) | mButtons;
  double sx = 1, sy = 1;
  switch (aWheel.deltaMode) {
    case DHYANA_WHEEL_DELTA_LINE:
      sx = sy = kPixelsPerLine;
      break;
    case DHYANA_WHEEL_DELTA_PAGE:
      sx = mParams.cssWidth;
      sy = mParams.cssHeight;
      break;
    default:
      e.modifiers |= EVENTFLAG_PRECISION_SCROLLING_DELTA;
      break;
  }
  // DOM: positive deltaY scrolls down. Chromium: positive scrolls up.
  int dx = int(lround(-aWheel.deltaX * sx));
  int dy = int(lround(-aWheel.deltaY * sy));
  if (!dx && !dy) return;
  if (dy && (e.modifiers & EVENTFLAG_CONTROL_DOWN)) mUI->CheckWheelZoom(dy > 0);
  mBrowser->GetHost()->SendMouseWheelEvent(e, dx, dy);
}

void HostView::Key(const DhyanaKey& aKey, const std::string& aKeyName,
                   const std::string& aCode, const std::string& aText) {
  if (!mBrowser) return;
  auto host = mBrowser->GetHost();
  KeyIds ids = LookupKey(aKeyName, aCode);
  uint32_t mods = CefModifiers(aKey.modifiers);
  // Location flags only for the modifier keys (not ArrowLeft, BracketRight).
  bool modifierKey = StartsWith(aCode, "Shift") || StartsWith(aCode, "Control") ||
                     StartsWith(aCode, "Alt") || StartsWith(aCode, "Meta") ||
                     StartsWith(aCode, "OS");
  if (modifierKey && EndsWith(aCode, "Left")) mods |= EVENTFLAG_IS_LEFT;
  if (modifierKey && EndsWith(aCode, "Right")) mods |= EVENTFLAG_IS_RIGHT;
  if (StartsWith(aCode, "Numpad")) mods |= EVENTFLAG_IS_KEY_PAD;
  if (aKey.repeat) mods |= EVENTFLAG_IS_REPEAT;
  // Gecko's keyCode differs from Windows VK codes for some keys (; = -), so
  // derive the VK from the DOM identity and fall back to Gecko's value.
  int vk = CefWindowsKeyCodeFromDomCodeAndKey(ids.domCode, ids.domKey);
  if (!vk) vk = int(aKey.keyCode);

  std::string text = aText;
  // Enter inserts "\r" (form submit, newline), as Chromium's own key
  // conversion does; the frontend sends no text for it.
  if (text.empty() && aKeyName == "Enter" && aKey.type != DHYANA_KEY_UP) {
    text = "\r";
  }
  // SendKeyboardEvent carries at most 3 UTF-16 units of text.
  char16_t text16[4] = {0, 0, 0, 0};
  std::u16string all16 = CefString(text).ToString16();
  bool textFits = !all16.empty() && all16.size() <= 3;
  if (textFits) memcpy(text16, all16.data(), all16.size() * sizeof(char16_t));

  static const bool sLegacy = getenv("DHYANA_CEF_LEGACY_KEYS") != nullptr;
  auto send = [&](cef_key_event_type_t aType, bool aWithText) {
    if (sLegacy) {
      CefKeyEvent k;
      k.type = aType;
      k.modifiers = mods;
      k.windows_key_code = vk;
      k.native_key_code = int(ids.xkbKeycode);
      k.character = aWithText ? text16[0] : 0;
      k.unmodified_character = k.character;
      host->SendKeyEvent(k);
      return;
    }
    CefKeyboardInputEvent k;
    k.type = aType;
    k.modifiers = mods;
    k.timestamp = 0;
    k.dom_code = ids.domCode;
    k.dom_key = ids.domKey;
    k.windows_key_code = vk;
    k.is_system_key = 0;
    if (aWithText) {
      memcpy(k.text, text16, sizeof text16);
      memcpy(k.unmodified_text, text16, sizeof text16);
    }
    host->SendKeyboardEvent(k);
  };

  switch (aKey.type) {
    case DHYANA_KEY_DOWN:
      if ((mods & (EVENTFLAG_CONTROL_DOWN | EVENTFLAG_ALT_DOWN |
                   EVENTFLAG_COMMAND_DOWN)) ||
          (vk >= 0x70 && vk <= 0x7B) || vk == 0x1B) {  // F1-F12, Escape
        mUI->ShortcutSent(vk, mods, aKeyName, aCode);
      } else if (!text.empty()) {
        mUI->TextSent(text, aKeyName, aCode);
      }
      send(KEYEVENT_RAWKEYDOWN, textFits);
      if (!text.empty()) {
        if (textFits) {
          send(KEYEVENT_CHAR, true);
        } else {
          host->ImeCommitText(text, CefRange::InvalidRange(), 0);
        }
      }
      break;
    case DHYANA_KEY_PRESS:
      if (textFits) {
        send(KEYEVENT_CHAR, true);
      } else if (!text.empty()) {
        host->ImeCommitText(text, CefRange::InvalidRange(), 0);
      }
      break;
    case DHYANA_KEY_UP:
      mUI->KeyUpSent(vk);
      send(KEYEVENT_KEYUP, false);
      break;
  }
}

void HostView::ImeSetComposition(const std::string& aText, int aCursor) {
  if (!mBrowser) return;
  CefString text(aText);
  int len16 = int(text.ToString16().size());
  std::vector<CefCompositionUnderline> underlines;
  CefCompositionUnderline u;
  u.range = CefRange(0, uint32_t(len16));
  u.color = 0xFF000000;
  u.background_color = 0;
  u.thick = 0;
  u.style = CEF_CUS_SOLID;
  underlines.push_back(u);
  int cursor = aCursor < 0 ? 0 : (aCursor > len16 ? len16 : aCursor);
  mComposing = !aText.empty();
  mBrowser->GetHost()->ImeSetComposition(text, underlines,
                                         CefRange::InvalidRange(),
                                         CefRange(uint32_t(cursor), uint32_t(cursor)));
}

void HostView::ImeCommit(const std::string& aText) {
  if (!mBrowser) return;
  mComposing = false;
  mBrowser->GetHost()->ImeCommitText(aText, CefRange::InvalidRange(), 0);
}

void HostView::ImeCancel() {
  if (!mBrowser) return;
  mComposing = false;
  mBrowser->GetHost()->ImeCancelComposition();
}

void HostView::FrameAck(const DhyanaFrameAck& aAck) {
  if (aAck.layer == DHYANA_LAYER_PIP) {
    mPip.Ack(aAck.generation, aAck.index);
    return;
  }
  if (aAck.layer == DHYANA_LAYER_ARTWORK) {
    mArtwork.Release();  // Gecko has its copy; the next image is a new one
    return;
  }
  if (aAck.layer > 1) return;
  if (mShared) {
    if (mDmabuf[aAck.layer].Ack(aAck.generation, aAck.index) && mBrowser) {
      mBrowser->GetHost()->Invalidate(aAck.layer ? PET_POPUP : PET_VIEW);
    }
  } else {
    mShm[aAck.layer].Ack(aAck.generation, aAck.index);
  }
}

// --- CefRenderHandler

void HostView::GetViewRect(CefRefPtr<CefBrowser>, CefRect& aRect) {
  int w = int(lround(mParams.cssWidth));
  int h = mCaptureHeight ? mCaptureHeight : int(lround(mParams.cssHeight));
  aRect = CefRect(0, 0, w > 0 ? w : 1, h > 0 ? h : 1);
}

bool HostView::GetScreenInfo(CefRefPtr<CefBrowser> aBrowser, CefScreenInfo& aInfo) {
  CefRect r;
  GetViewRect(aBrowser, r);
  aInfo.device_scale_factor = float(mParams.dpr);
  aInfo.rect = r;
  aInfo.available_rect = r;
  return true;
}

bool HostView::GetScreenPoint(CefRefPtr<CefBrowser>, int aX, int aY, int& aSX,
                              int& aSY) {
  // Gecko maps view coordinates to the screen when it needs to.
  aSX = aX;
  aSY = aY;
  return true;
}

void HostView::OnPopupShow(CefRefPtr<CefBrowser>, bool aShow) {
  mPopupShown = aShow;
  if (!aShow) {
    mShm[1].Release();
    mDmabuf[1].Release();
  }
  if (Live()) Msg(aShow ? DHYANA_MSG_POPUP_SHOW : DHYANA_MSG_POPUP_HIDE, mViewId).Send();
}

void HostView::OnPopupSize(CefRefPtr<CefBrowser>, const CefRect& aRect) {
  if (!Live()) return;
  DhyanaRectF r{double(aRect.x), double(aRect.y), double(aRect.width),
                double(aRect.height)};
  Msg(DHYANA_MSG_POPUP_RECT, mViewId).Struct(r).Send();
}

void HostView::OnPaint(CefRefPtr<CefBrowser>, PaintElementType aType,
                       const RectList& aDirty, const void* aBuffer, int aW,
                       int aH) {
  if (!Live() || mCapturing) return;
  int layer = aType == PET_POPUP ? 1 : 0;
  mShm[layer].Paint(aBuffer, aW, aH, ToRects(aDirty));
}

void HostView::OnAcceleratedPaint(CefRefPtr<CefBrowser>, PaintElementType aType,
                                  const RectList& aDirty,
                                  const CefAcceleratedPaintInfo& aInfo) {
  if (!Live() || mCapturing) return;
  int layer = aType == PET_POPUP ? 1 : 0;
  DmabufSource src;
  src.width = aInfo.extra.coded_size.width;
  src.height = aInfo.extra.coded_size.height;
  // DRM fourccs name the little-endian word: BGRA bytes are ARGB8888.
  src.fourcc = aInfo.format == CEF_COLOR_TYPE_RGBA_8888 ? 0x34324241u  // AB24
                                                        : 0x34325241u;  // AR24
  src.modifier = aInfo.modifier;
  src.planeCount = aInfo.plane_count > 4 ? 4 : aInfo.plane_count;
  for (int i = 0; i < src.planeCount; ++i) {
    src.fds[i] = aInfo.planes[i].fd;
    src.strides[i] = aInfo.planes[i].stride;
    src.offsets[i] = aInfo.planes[i].offset;
  }
  mDmabuf[layer].Paint(src, ToRects(aDirty));
}

void HostView::OnImeCompositionRangeChanged(CefRefPtr<CefBrowser>,
                                            const CefRange& aRange,
                                            const RectList& aBounds) {
  if (!Live() || aBounds.empty()) return;
  int x0 = aBounds[0].x, y0 = aBounds[0].y;
  int x1 = x0 + aBounds[0].width, y1 = y0 + aBounds[0].height;
  for (const CefRect& r : aBounds) {
    x0 = std::min(x0, r.x);
    y0 = std::min(y0, r.y);
    x1 = std::max(x1, r.x + r.width);
    y1 = std::max(y1, r.y + r.height);
  }
  DhyanaImeRange m{};
  m.caret = DhyanaRectF{double(x0), double(y0), double(x1 - x0), double(y1 - y0)};
  m.from = aRange.from;
  m.to = aRange.to;
  Msg(DHYANA_MSG_IME_RANGE, mViewId).Struct(m).Send();
  mUI->ImeRange(x0, y0, x1 - x0, y1 - y0);
}

// --- CefLifeSpanHandler

bool HostView::OnBeforePopup(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>,
                             int aPopupId, const CefString& aUrl,
                             const CefString&,
                             cef_window_open_disposition_t aDisposition,
                             bool aUserGesture, const CefPopupFeatures&,
                             CefWindowInfo& aWindowInfo,
                             CefRefPtr<CefClient>& aClient,
                             CefBrowserSettings& aSettings,
                             CefRefPtr<CefDictionaryValue>& aInfo, bool*) {
  Log(1, "view %u: OnBeforePopup %s", mViewId, aUrl.ToString().c_str());
  if (!Live() || gShuttingDown) return true;
  uint32_t requestId = ++gNextRequestId;
  // A hidden windowless browser that keeps window.opener; Gecko decides
  // whether it becomes a tab (HOST_PROTOCOL.md, New windows).
  CefRefPtr<HostView> popup = new HostView(0, mParams);
  popup->mShared = mShared;
  popup->SetPendingWindow(requestId, mContext);
  aWindowInfo.SetAsWindowless(kNullWindowHandle);
  aWindowInfo.shared_texture_enabled = mShared;
  // Inherits the opener's flags, external begin frames included.
  aWindowInfo.external_begin_frame_enabled = mParams.externalBeginFrame;
  FillSettings(aSettings, mParams);
  aInfo = BrowserInfo(IsPrivate());
  aClient = popup;
  ++gLiveBrowsers;

  PendingRequest req;
  req.openerId = mViewId;
  req.popupId = aPopupId;
  req.url = aUrl.ToString();
  req.params = mParams;
  req.context = mContext;
  req.popup = popup;
  gRequests[requestId] = std::move(req);
  SendNewWindowRequest(requestId, aUrl.ToString(), aDisposition, aUserGesture);
  return false;
}

void HostView::OnFrameCreated(CefRefPtr<CefBrowser>,
                              CefRefPtr<CefFrame> aFrame) {
#ifdef CEF_HAS_WINDOW_NOISE_EXCEPTIONS
  // Sent once the frame has a process.
  if (gNoisePolicy) SendNoiseExceptions(aFrame, IsPrivate());
#endif
}

void HostView::OnBeforePopupAborted(CefRefPtr<CefBrowser>, int aPopupId) {
  for (auto& [id, req] : gRequests) {
    if (req.openerId == mViewId && req.popupId == aPopupId && req.popup) {
      req.popup = nullptr;
      --gLiveBrowsers;
      MaybeFinishShutdown();
      break;
    }
  }
}

void HostView::SendNewWindowRequest(uint32_t aRequestId, const std::string& aUrl,
                                    cef_window_open_disposition_t aDisposition,
                                    bool aGesture) {
  DhyanaNewWindowRequest r{aRequestId, uint32_t(aGesture)};
  Msg(DHYANA_MSG_NEW_WINDOW_REQUEST, mViewId)
      .Struct(r)
      .Str(aUrl.size() > 32768 ? aUrl.substr(0, 32768) : aUrl)
      .Str(DispositionName(aDisposition))
      .Send();
}

void HostView::OnAfterCreated(CefRefPtr<CefBrowser> aBrowser) {
  mBrowser = aBrowser;
  auto host = aBrowser->GetHost();
  if (mCloseRequested) {
    // Not from here: CEF is still creating the browser, and uses it after this.
    CefPostTask(TID_UI, base::BindOnce(
                            [](CefRefPtr<CefBrowser> aClosed) {
                              aClosed->GetHost()->CloseBrowser(true);
                            },
                            aBrowser));
    return;
  }
  if (mPendingRequestId) {
    if (mAdoptAs > 0) {
      Adopt(uint32_t(mAdoptAs));
      return;
    }
    host->WasHidden(true);  // until Gecko adopts it
    return;
  }
  if (mInspectedId) {
    // A DevTools frontend: SetActive may have come before the browser, so
    // apply it now, and paint at the size Gecko asked for.
    Log(1, "view %u: DevTools browser created (inspects %u)", mViewId,
        mInspectedId);
    host->WasHidden(!mActive);
    host->WasResized();
    host->Invalidate(PET_VIEW);
  }
  if (mHasPendingZoom) host->SetZoomLevel(mPendingZoom);
  // A SET_FRAME_RATE that came while the browser was being created.
  if (mParams.frameRate) host->SetWindowlessFrameRate(int(mParams.frameRate));
  if (!mMaxAutoSize.IsEmpty()) {
    SizeToContent(mMaxAutoSize.width, mMaxAutoSize.height);
  }
  if (mPendingMuted >= 0) host->SetAudioMuted(mPendingMuted != 0);
  if (!mActive) host->WasHidden(true);
  if (mFocused) host->SetFocus(true);
  if (!mPendingLoad.empty()) {
    aBrowser->GetMainFrame()->LoadURL(mPendingLoad);
    mPendingLoad.clear();
  }
  if (mViewId) Msg(DHYANA_MSG_VIEW_CREATED, mViewId).Send();
  ExtensionViewCreated(this);
}

void HostView::OnBeforeClose(CefRefPtr<CefBrowser>) {
  if (mInspectedId) {
    if (CefRefPtr<HostView> inspected = FindView(mInspectedId)) {
      if (inspected->mDevToolsId == mViewId) inspected->mDevToolsId = 0;
    }
  }
  CancelContextMenu(!mCloseRequested, "browser closed");
  mChooser.Drop(!mCloseRequested, "browser closed");
  mUI->Drop(!mCloseRequested, "browser closed");
  if (mBrowser) {
    gLingering.erase(mBrowser->GetIdentifier());
    ForgetDownloads(mBrowser->GetIdentifier());
    ExtensionViewClosed(mBrowser->GetIdentifier());
  }
  mAccessibility->Disable();
  mBrowser = nullptr;
  if (gLiveBrowsers) --gLiveBrowsers;
  if (mPendingRequestId) {
    // Closed itself (or was closed) while waiting for NEW_WINDOW_REPLY.
    auto it = gRequests.find(mPendingRequestId);
    if (it != gRequests.end() && it->second.popup.get() == this) gRequests.erase(it);
    mPendingRequestId = 0;
  }
  ReleasePrivateContext(this, mParams, mContext);
  // A view that closed itself (window.close()) is gone for Gecko too.
  if (mViewId && !mCloseRequested) {
    auto it = gViews.find(mViewId);
    if (it != gViews.end() && it->second.get() == this) gViews.erase(it);
    Msg(DHYANA_MSG_VIEW_CLOSED, mViewId).Send();
  }
  MaybeFinishShutdown();
}

// --- CefLoadHandler

void HostView::OnLoadingStateChange(CefRefPtr<CefBrowser>, bool aLoading,
                                    bool aCanGoBack, bool aCanGoForward) {
  if (!aLoading) mCrossDocPending = false;
  if (!Live()) return;
  DhyanaLoadingState s{uint32_t(aLoading), uint32_t(aCanGoBack),
                       uint32_t(aCanGoForward)};
  Msg(DHYANA_MSG_LOADING_STATE, mViewId).Struct(s).Send();
  SendSecurityState(mViewId, mBrowser, mLastSecurity);
  SendHistory();
}

void HostView::OnLoadError(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame,
                           ErrorCode aCode, const CefString& aText,
                           const CefString& aUrl) {
  if (!Live() || !aFrame->IsMain() || aCode == ERR_ABORTED) return;
  Msg(DHYANA_MSG_LOAD_ERROR, mViewId)
      .Struct(DhyanaLoadError{int32_t(aCode)})
      .Str(aUrl.ToString().substr(0, 32768))
      .Str(aText.ToString())
      .Send();
}

// --- CefDisplayHandler

void HostView::OnAddressChange(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame,
                               const CefString& aUrl) {
  if (!aFrame->IsMain()) return;
  bool sameDocument = !mCrossDocPending;
  mCrossDocPending = false;
  if (!sameDocument) mUI->Drop(true, "navigation");
  std::string url = aUrl.ToString();
  if (!Live()) return;
  SendSecurityState(mViewId, mBrowser, mLastSecurity);
  if (url == mLastUrl && sameDocument) return;
  mLastUrl = url;
  // data: URLs can be long; Gecko only needs to show something sane.
  if (url.size() > 60000) url.resize(60000);
  Msg(DHYANA_MSG_URL_CHANGED, mViewId)
      .Struct(DhyanaUrlChanged{uint32_t(sameDocument)})
      .Str(url)
      .Send();
  SendHistory();
}

void HostView::OnTitleChange(CefRefPtr<CefBrowser>, const CefString& aTitle) {
  std::string t = aTitle.ToString();
  if (t.size() > 8192) t.resize(8192);
  mLastTitle = t;
  if (!Live()) return;
  Msg(DHYANA_MSG_TITLE_CHANGED, mViewId).Str(t).Send();
  SendHistory();
}

void HostView::OnFaviconURLChange(CefRefPtr<CefBrowser>,
                                  const std::vector<CefString>& aUrls) {
  if (!Live()) return;
  Msg msg(DHYANA_MSG_FAVICON_CHANGED, mViewId);
  std::vector<std::string> urls;
  size_t total = 0;
  for (const CefString& u : aUrls) {
    std::string s = u.ToString();
    if (s.size() > 8192 || total + s.size() + 4 > 48000) continue;
    total += s.size() + 4;
    urls.push_back(std::move(s));
  }
  msg.Struct(DhyanaCount{uint32_t(urls.size())});
  for (const std::string& s : urls) msg.Str(s);
  msg.Send();
}

void HostView::OnStatusMessage(CefRefPtr<CefBrowser>, const CefString& aText) {
  if (!Live()) return;
  std::string t = aText.ToString();
  if (t.size() > 8192) t.resize(8192);
  Msg(DHYANA_MSG_STATUS, mViewId).Str(t).Send();
}

void HostView::OnLoadingProgressChange(CefRefPtr<CefBrowser>, double aProgress) {
  if (!Live()) return;
  Msg(DHYANA_MSG_LOAD_PROGRESS, mViewId).Struct(DhyanaLoadProgress{aProgress}).Send();
}

bool HostView::OnCursorChange(CefRefPtr<CefBrowser>, CefCursorHandle,
                              cef_cursor_type_t aType, const CefCursorInfo&) {
  if (!Live()) return true;
  std::string name = CursorName(aType);
  if (mLastCursorSet && name == mLastCursor) return true;
  mLastCursorSet = true;
  mLastCursor = name;
  Msg(DHYANA_MSG_CURSOR, mViewId).Str(name).Send();
  return true;
}

bool HostView::OnConsoleMessage(CefRefPtr<CefBrowser>, cef_log_severity_t,
                                const CefString& aMessage,
                                const CefString& aSource, int aLine) {
  Log(1, "[console view %u] %s (%s:%d)", mViewId, aMessage.ToString().c_str(),
      aSource.ToString().c_str(), aLine);
  return true;  // keep it out of cef.log
}

// --- CefRequestHandler

bool HostView::OnBeforeBrowse(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame,
                              CefRefPtr<CefRequest> aRequest, bool, bool) {
  std::string url = aRequest->GetURL().ToString();
  // The spec's Security rules: no file:// in engine tabs (file pickers grant
  // access to specific files later), and none of Chromium's own pages.
  if (!mInspectedId && IsForbiddenURL(url)) {
    Log(0, "view %u: refused %s", mViewId, url.substr(0, 200).c_str());
    return true;
  }
  if (aFrame->IsMain()) {
    mCrossDocPending = true;
    CancelContextMenu(true, "navigation");
  }
  if (!mParams.isPrivate) NoteVisit(url);
  return false;
}

CefRefPtr<CefResourceRequestHandler> HostView::GetResourceRequestHandler(
    CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>, CefRefPtr<CefRequest> aRequest,
    bool aIsNavigation, bool, const CefString&, bool&) {
  return RequestChecker(this, aRequest, aIsNavigation, mParams.contextId,
                        mParams.isPrivate);
}

void HostView::NoteRedirect(const std::string& aFrom, const std::string& aTo) {
  mRedirectFrom = aFrom;
  mRedirectTo = aTo;
}

std::string HostView::TakeRedirectSource(const std::string& aUrl) {
  std::string from = std::move(mRedirectFrom), to = std::move(mRedirectTo);
  mRedirectFrom.clear();
  mRedirectTo.clear();
  return to == aUrl ? from : "";
}

bool HostView::OnOpenURLFromTab(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>,
                                const CefString& aUrl,
                                cef_window_open_disposition_t aDisposition,
                                bool aUserGesture) {
  if (aDisposition == CEF_WOD_CURRENT_TAB) return false;
  if (!Live()) return true;
  // Ctrl/middle click and similar: no opener, so no CEF window yet.
  RequestNewTab(aUrl.ToString(), aDisposition, aUserGesture);
  return true;
}

void HostView::RequestNewTab(const std::string& aUrl,
                             cef_window_open_disposition_t aDisposition,
                             bool aGesture) {
  if (!Live()) return;
  uint32_t requestId = ++gNextRequestId;
  PendingRequest req;
  req.openerId = mViewId;
  req.url = aUrl;
  req.params = mParams;
  req.context = mContext;
  gRequests[requestId] = std::move(req);
  SendNewWindowRequest(requestId, aUrl, aDisposition, aGesture);
}

void HostView::OnRenderProcessTerminated(CefRefPtr<CefBrowser>,
                                         TerminationStatus aStatus, int aCode,
                                         const CefString& aError) {
  uint32_t status = DHYANA_RENDERER_ABNORMAL;
  switch (aStatus) {
    case TS_PROCESS_WAS_KILLED: status = DHYANA_RENDERER_KILLED; break;
    case TS_PROCESS_CRASHED: status = DHYANA_RENDERER_CRASHED; break;
    case TS_PROCESS_OOM: status = DHYANA_RENDERER_OOM; break;
    case TS_LAUNCH_FAILED: status = DHYANA_RENDERER_LAUNCH_FAILED; break;
    default: break;
  }
  Log(0, "view %u: renderer gone (status %d, code %d)", mViewId, int(aStatus),
      aCode);
  CancelContextMenu(true, "renderer gone");
  mUI->Drop(true, "renderer gone");
  mAccessibility->Disable();
  CloseDevTools();
  if (!Live()) return;
  Msg(DHYANA_MSG_RENDERER_GONE, mViewId)
      .Struct(DhyanaRendererGone{status, int32_t(aCode)})
      .Str(aError.ToString())
      .Send();
}

namespace {

uint32_t gNextMenuId = 0;

// At most aMax bytes of aStr, cut on a UTF-8 character boundary.
std::string Capped(const std::string& aStr, size_t aMax, uint32_t aBit,
                   uint32_t& aTruncated) {
  if (aStr.size() <= aMax) return aStr;
  size_t n = aMax;
  while (n > 0 && (uint8_t(aStr[n]) & 0xC0) == 0x80) --n;
  aTruncated |= aBit;
  return aStr.substr(0, n);
}

}  // namespace

bool HostView::RunContextMenu(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame,
                              CefRefPtr<CefContextMenuParams> aParams,
                              CefRefPtr<CefMenuModel> aModel,
                              CefRefPtr<CefRunContextMenuCallback> aCallback) {
  CancelContextMenu(true, "replaced");
  if (aModel) {
    std::string ids;
    for (size_t i = 0; i < aModel->GetCount(); ++i) {
      ids += " " + std::to_string(aModel->GetCommandIdAt(i));
    }
    Log(1, "view %u: CEF's default menu ids:%s", mViewId, ids.c_str());
  }
  if (!Live() || mPendingRequestId) {
    aCallback->Cancel();
    return true;
  }
  uint32_t truncated = 0;
  std::vector<CefString> suggestions;
  aParams->GetDictionarySuggestions(suggestions);
  if (suggestions.size() > DHYANA_CM_MAX_SUGGESTIONS) {
    suggestions.resize(DHYANA_CM_MAX_SUGGESTIONS);
  }
  uint32_t requestId = ++gNextMenuId;
  if (!requestId) requestId = ++gNextMenuId;
  std::string pageUrl = aParams->GetPageUrl().ToString();
  std::string misspelled = aParams->GetMisspelledWord().ToString();

  DhyanaContextMenu m{};
  m.x = aParams->GetXCoord();
  m.y = aParams->GetYCoord();
  m.requestId = requestId;
  m.typeFlags = uint32_t(aParams->GetTypeFlags()) & 63u;
  m.mediaType = uint32_t(aParams->GetMediaType());
  if (m.mediaType > DHYANA_CM_MEDIA_PLUGIN) m.mediaType = DHYANA_CM_MEDIA_NONE;
  m.mediaFlags = uint32_t(aParams->GetMediaStateFlags()) &
                 (DHYANA_CM_MEDIAFLAG_IN_ERROR | DHYANA_CM_MEDIAFLAG_PAUSED |
                  DHYANA_CM_MEDIAFLAG_MUTED | DHYANA_CM_MEDIAFLAG_LOOP |
                  DHYANA_CM_MEDIAFLAG_CAN_SAVE | DHYANA_CM_MEDIAFLAG_HAS_AUDIO |
                  DHYANA_CM_MEDIAFLAG_CONTROLS);
  m.editFlags = uint32_t(aParams->GetEditStateFlags()) & 127u;
  m.isSpellcheckable = uint32_t(aParams->IsSpellCheckEnabled());
  m.hasImageContents = uint32_t(aParams->HasImageContents());
  m.suggestionCount = uint32_t(suggestions.size());

  std::string link = Capped(aParams->GetLinkUrl().ToString(), DHYANA_CM_MAX_URL,
                            DHYANA_CM_TRUNCATED_LINK, truncated);
  std::string title = Capped(aParams->GetTitleText().ToString(),
                             DHYANA_CM_MAX_SHORT, DHYANA_CM_TRUNCATED_OTHER,
                             truncated);
  std::string src = Capped(aParams->GetSourceUrl().ToString(),
                           DHYANA_CM_MAX_URL, DHYANA_CM_TRUNCATED_SRC, truncated);
  std::string page = Capped(pageUrl, DHYANA_CM_MAX_URL,
                            DHYANA_CM_TRUNCATED_OTHER, truncated);
  std::string frame = Capped(aParams->GetFrameUrl().ToString(),
                             DHYANA_CM_MAX_URL, DHYANA_CM_TRUNCATED_OTHER,
                             truncated);
  std::string selection = Capped(aParams->GetSelectionText().ToString(),
                                 DHYANA_CM_MAX_TEXT,
                                 DHYANA_CM_TRUNCATED_SELECTION, truncated);
  std::string word = Capped(misspelled, DHYANA_CM_MAX_SHORT,
                            DHYANA_CM_TRUNCATED_OTHER, truncated);
  std::vector<std::string> sugg;
  for (auto& s : suggestions) {
    sugg.push_back(Capped(s.ToString(), DHYANA_CM_MAX_SHORT,
                          DHYANA_CM_TRUNCATED_OTHER, truncated));
  }
  m.truncated = truncated;

  Msg msg(DHYANA_MSG_CONTEXT_MENU, mViewId);
  msg.Struct(m).Str(link).Str(title).Str(src).Str(page).Str(frame)
      .Str(selection).Str(word);
  for (auto& s : sugg) msg.Str(s);
  if (!msg.Send()) {
    Log(0, "view %u: context menu did not fit a message", mViewId);
    aCallback->Cancel();
    return true;
  }
  Log(1, "view %u: context menu %u at %g,%g type %#x edit %#x", mViewId,
      requestId, m.x, m.y, m.typeFlags, m.editFlags);
  mMenuRequestId = requestId;
  mMenuCallback = aCallback;
  mMenuFrame = aFrame;
  mMenuMisspelled = misspelled;
  mMenuPageUrl = pageUrl;
  return true;
}

#if defined(CEF_HAS_DEVICE_CHOOSER)
bool HostView::OnShowDeviceChooser(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>,
                                   cef_device_chooser_type_t aType,
                                   const CefString& aOrigin,
                                   CefRefPtr<CefDeviceChooser> aChooser) {
  // false: CEF cancels it (Alloy style has no default dialog).
  return Live() && mChooser.Show(mViewId, aType, aOrigin, aChooser);
}
#endif

void HostView::CancelContextMenu(bool aNotify, const char* aWhy) {
  if (!mMenuRequestId) return;
  uint32_t id = mMenuRequestId;
  auto callback = mMenuCallback;
  mMenuRequestId = 0;
  mMenuCallback = nullptr;
  mMenuFrame = nullptr;
  Log(1, "view %u: context menu %u dropped (%s)", mViewId, id, aWhy);
  if (callback) callback->Cancel();
  if (aNotify && mViewId) {
    Msg(DHYANA_MSG_CONTEXT_MENU_CLOSED, mViewId)
        .Struct(DhyanaContextMenuClosed{id})
        .Send();
  }
}

void HostView::ContextMenuCommand(const DhyanaContextMenuCommand& aCmd,
                                  const std::string& aArg) {
  if (!mMenuRequestId || aCmd.requestId != mMenuRequestId) {
    Log(1, "view %u: stale context menu command %u for %u", mViewId,
        aCmd.command, aCmd.requestId);
    return;
  }
  auto callback = mMenuCallback;
  auto frame = mMenuFrame;
  std::string misspelled = mMenuMisspelled;
  std::string pageUrl = mMenuPageUrl;
  mMenuRequestId = 0;
  mMenuCallback = nullptr;
  mMenuFrame = nullptr;
  // Close CEF's menu state first, then act, so a command that opens another
  // menu or navigates doesn't find this one still running.
  if (callback) callback->Cancel();
  if (!mBrowser) return;
  if (!frame || !frame->IsValid()) frame = mBrowser->GetFocusedFrame();
  if (!frame) frame = mBrowser->GetMainFrame();
  auto host = mBrowser->GetHost();
  Log(1, "view %u: context menu %u command %u", mViewId, aCmd.requestId,
      aCmd.command);
  switch (aCmd.command) {
    case DHYANA_CM_CANCEL: break;
    case DHYANA_CM_BACK: GoBack(); break;
    case DHYANA_CM_FORWARD: GoForward(); break;
    case DHYANA_CM_RELOAD: Reload(false); break;
    case DHYANA_CM_STOP: Stop(); break;
    case DHYANA_CM_UNDO: frame->Undo(); break;
    case DHYANA_CM_REDO: frame->Redo(); break;
    case DHYANA_CM_CUT: frame->Cut(); break;
    case DHYANA_CM_COPY: frame->Copy(); break;
    case DHYANA_CM_PASTE: frame->Paste(); break;
    case DHYANA_CM_PASTE_PLAIN: frame->PasteAndMatchStyle(); break;
    case DHYANA_CM_DELETE: frame->Delete(); break;
    case DHYANA_CM_SELECT_ALL: frame->SelectAll(); break;
    case DHYANA_CM_REPLACE_MISSPELLING:
      if (!aArg.empty()) host->ReplaceMisspelling(aArg);
      break;
    case DHYANA_CM_ADD_TO_DICTIONARY: {
      std::string word = aArg.empty() ? misspelled : aArg;
      if (!word.empty()) host->AddWordToDictionary(word);
      break;
    }
    case DHYANA_CM_VIEW_SOURCE: {
      std::string url = frame->GetURL().ToString();
      if (url.empty()) url = pageUrl;
      if (!url.empty() && url.compare(0, 12, "view-source:") != 0) {
        RequestNewTab("view-source:" + url, CEF_WOD_NEW_FOREGROUND_TAB, true);
      }
      break;
    }
    case DHYANA_CM_INSPECT:
      Log(0, "view %u: inspect is not supported yet", mViewId);
      break;
    default:
      Log(0, "view %u: unknown context menu command %u", mViewId, aCmd.command);
      break;
  }
}

// --- History

namespace {
class HistoryVisitor final : public CefNavigationEntryVisitor {
 public:
  bool Visit(CefRefPtr<CefNavigationEntry> aEntry, bool aCurrent, int aIndex,
             int aTotal) override {
    std::string url = aEntry->GetURL().ToString();
    if (url.size() > 4096) url.resize(4096);
    std::string title = aEntry->GetTitle().ToString();
    if (title.size() > 1024) title.resize(1024);
    entries.emplace_back(std::move(url), std::move(title));
    if (aCurrent) current = aIndex;
    return true;
  }
  std::vector<std::pair<std::string, std::string>> entries;
  int current = -1;
  IMPLEMENT_REFCOUNTING(HistoryVisitor);
};
}  // namespace

void HostView::SendHistory() {
  if (!mBrowser || !Live()) return;
  CefRefPtr<HistoryVisitor> v = new HistoryVisitor();
  mBrowser->GetHost()->GetNavigationEntries(v, false);
  const auto& e = v->entries;
  int n = int(e.size());
  int cur = v->current < 0 ? n - 1 : v->current;
  // A window around the current entry that fits one message.
  auto cost = [&](int i) { return e[size_t(i)].first.size() + e[size_t(i)].second.size() + 8; };
  size_t budget = DHYANA_MAX_MESSAGE - 256;
  int lo = cur, hi = cur;
  size_t used = n ? cost(cur) : 0;
  if (!n) lo = 0, hi = -1;
  bool grew = true;
  while (grew) {
    grew = false;
    if (lo > 0 && used + cost(lo - 1) <= budget) {
      used += cost(--lo);
      grew = true;
    }
    if (hi + 1 < n && used + cost(hi + 1) <= budget) {
      used += cost(++hi);
      grew = true;
    }
  }
  DhyanaHistory h{n ? cur : -1, uint32_t(n), uint32_t(lo), uint32_t(hi - lo + 1)};
  std::string key;
  key.append(reinterpret_cast<const char*>(&h), sizeof h);
  Msg msg(DHYANA_MSG_HISTORY, mViewId);
  msg.Struct(h);
  for (int i = lo; i <= hi; ++i) {
    msg.Str(e[size_t(i)].first).Str(e[size_t(i)].second);
    key += e[size_t(i)].first;
    key += '\0';
    key += e[size_t(i)].second;
    key += '\0';
  }
  if (key == mLastHistory) return;
  mLastHistory = std::move(key);
  msg.Send();
}

}  // namespace dhyana
