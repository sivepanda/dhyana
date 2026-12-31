/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// One Blink view: a windowless CefBrowser and its CefClient. UI thread only.

#ifndef DhyanaHostView_h
#define DhyanaHostView_h

#include <memory>
#include <functional>
#include <string>

#include "DhyanaHostProtocol.h"
#include "HostDevices.h"
#include "HostAccessibility.h"
#include "HostFrames.h"
#include "HostDownloads.h"
#include "HostDrag.h"
#include "HostUI.h"
#include "include/cef_client.h"
#include "include/cef_request_context.h"

namespace dhyana {

struct ViewParams {
  double cssWidth = 800, cssHeight = 600, dpr = 1.0;
  uint32_t contextId = 0;
  bool isPrivate = false;
  bool wantsShared = false;
  uint32_t backgroundRGBA = 0xFFFFFFFF;
  uint32_t frameRate = 0;
  // DHYANA_VIEW_EXTERNAL_BEGIN_FRAME: frames only on Gecko's BEGIN_FRAME.
  bool externalBeginFrame = false;
};

class HostView final : public CefClient,
                       public CefRenderHandler,
                       public CefLifeSpanHandler,
                       public CefFrameHandler,
                       public CefLoadHandler,
                       public CefDisplayHandler,
                       public CefRequestHandler,
                       public CefContextMenuHandler,
                       public CefPermissionHandler {
 public:
  // aViewId 0: a new window waiting for Gecko's NEW_WINDOW_REPLY.
  HostView(uint32_t aViewId, const ViewParams& aParams);
  ~HostView() override { mUI->Detach(); }

  // Messages from Gecko.
  bool Create(const std::string& aUrl, CefRefPtr<CefRequestContext> aContext);
  void Close();
  void LoadURL(const std::string& aUrl);
  void GoBack();
  void GoForward();
  void Stop();
  void Reload(bool aBypassCache);
  void SetSize(double aW, double aH, double aDpr);
  // A picture of the whole page (HostUI::SavePage): as high as the page, and
  // no frames for Gecko, until EndCapture.
  void SetCaptureHeight(int aHeight);
  void EndCapture();
  bool Capturing() const { return mCapturing; }
  double Scale() const { return mParams.dpr; }
  // Reports the page's own size (extensionPopupSize) from now on.
  void SizeToContent(int aMaxWidth, int aMaxHeight);
  void SetActive(bool aActive);
  void SetFocus(bool aFocused);
  void SetZoom(double aFactor);
  void BeginFrame();
  void SetFrameRate(uint32_t aRate);
  void SetMuted(bool aMuted);
  void Mouse(const DhyanaMouse& aMouse);
  void Wheel(const DhyanaWheel& aWheel);
  void Key(const DhyanaKey& aKey, const std::string& aKeyName,
           const std::string& aCode, const std::string& aText);
  void ImeSetComposition(const std::string& aText, int aCursor);
  void ImeCommit(const std::string& aText);
  void ImeCancel();
  void FrameAck(const DhyanaFrameAck& aAck);
  void ContextMenuCommand(const DhyanaContextMenuCommand& aCmd,
                          const std::string& aArg);
  void DeviceChooserReply(const DhyanaDeviceChooserReply& aReply) {
    mChooser.Reply(aReply);
  }
  void ShowDevTools(const DhyanaShowDevTools& aMsg);
  void CloseDevTools();
  // Shows a panel ("console", "network", ...) of the open DevTools.
  void ShowDevToolsPanel(const std::string& aPanel);
  // Media keys and picture-in-picture (HostMedia.cpp).
  void MediaAction(const DhyanaMediaAction& aMsg);
  void PipEnter(const DhyanaPipEnter& aMsg);
  void PipSize(const DhyanaPipSize& aMsg);
  void PipCommand(const DhyanaPipCommand& aMsg);
  void OnArtwork(const std::string& aUrl, CefRefPtr<CefImage> aImage);
  void SetAccessibility(bool aOn);
  void SetCaretBrowsing(bool aOn);
  HostAccessibility* Accessibility() { return mAccessibility.get(); }

  uint32_t Id() const { return mViewId; }
  bool IsPrivate() const { return mParams.isPrivate; }
  // Where the page that is loading was redirected from, for its next check.
  // IO thread.
  void NoteRedirect(const std::string& aFrom, const std::string& aTo);
  std::string TakeRedirectSource(const std::string& aUrl);
  bool HasBrowser() const { return !!mBrowser; }
  // Gecko knows this view and hasn't closed it.
  bool Live() const { return mViewId != 0 && !mCloseRequested; }
  HostUI* UI() const { return mUI.get(); }
  DownloadOrigin DownloadsFrom() const;
  CefRefPtr<CefBrowser> Browser() const { return mBrowser; }
  CefRefPtr<CefRequestContext> Context() const { return mContext; }

  // CefClient
  CefRefPtr<CefRenderHandler> GetRenderHandler() override { return this; }
  CefRefPtr<CefLifeSpanHandler> GetLifeSpanHandler() override { return this; }
  CefRefPtr<CefLoadHandler> GetLoadHandler() override { return this; }
#ifdef CEF_HAS_WINDOW_NOISE_EXCEPTIONS
  CefRefPtr<CefFrameHandler> GetFrameHandler() override { return this; }
#endif
  CefRefPtr<CefDisplayHandler> GetDisplayHandler() override { return this; }
  CefRefPtr<CefRequestHandler> GetRequestHandler() override { return this; }
  CefRefPtr<CefContextMenuHandler> GetContextMenuHandler() override {
    return this;
  }
  CefRefPtr<CefDialogHandler> GetDialogHandler() override { return mUI; }
  CefRefPtr<CefJSDialogHandler> GetJSDialogHandler() override { return mUI; }
  CefRefPtr<CefDownloadHandler> GetDownloadHandler() override { return mUI; }
  CefRefPtr<CefFindHandler> GetFindHandler() override { return mUI; }
  CefRefPtr<CefPrintHandler> GetPrintHandler() override { return mUI; }
  CefRefPtr<CefKeyboardHandler> GetKeyboardHandler() override { return mUI; }
  CefRefPtr<CefPermissionHandler> GetPermissionHandler() override {
    return this;
  }

  bool OnProcessMessageReceived(CefRefPtr<CefBrowser>,
                                CefRefPtr<CefFrame> aFrame,
                                CefProcessId aSource,
                                CefRefPtr<CefProcessMessage> aMessage) override;

  // CefRenderHandler
  CefRefPtr<CefAccessibilityHandler> GetAccessibilityHandler() override {
    return mAccessibility;
  }
  void OnScrollOffsetChanged(CefRefPtr<CefBrowser>, double aX,
                             double aY) override {
    mAccessibility->OnScroll(aX, aY);
  }
  void GetViewRect(CefRefPtr<CefBrowser>, CefRect& aRect) override;
  bool GetScreenInfo(CefRefPtr<CefBrowser>, CefScreenInfo& aInfo) override;
  bool GetScreenPoint(CefRefPtr<CefBrowser>, int aX, int aY, int& aSX,
                      int& aSY) override;
  void OnPopupShow(CefRefPtr<CefBrowser>, bool aShow) override;
  void OnPopupSize(CefRefPtr<CefBrowser>, const CefRect& aRect) override;
  void OnPaint(CefRefPtr<CefBrowser>, PaintElementType aType,
               const RectList& aDirty, const void* aBuffer, int aW,
               int aH) override;
  void OnAcceleratedPaint(CefRefPtr<CefBrowser>, PaintElementType aType,
                          const RectList& aDirty,
                          const CefAcceleratedPaintInfo& aInfo) override;
  void OnImeCompositionRangeChanged(CefRefPtr<CefBrowser>,
                                    const CefRange& aRange,
                                    const RectList& aBounds) override;
  void OnVirtualKeyboardRequested(CefRefPtr<CefBrowser>,
                                  TextInputMode aMode) override {
    mUI->TextInput(aMode != CEF_TEXT_INPUT_MODE_NONE);
  }
  bool StartDragging(CefRefPtr<CefBrowser>, CefRefPtr<CefDragData> aData,
                     DragOperationsMask aOps, int, int) override {
    mButtons = 0;  // the drag gets the mouseup
    return StartDrag(this, aData, aOps);
  }
  void UpdateDragCursor(CefRefPtr<CefBrowser>, DragOperation aOp) override {
    mUI->DragCursor(aOp);
  }

#ifdef CEF_HAS_OSR_PICTURE_IN_PICTURE  // our cef-osr-picture-in-picture.diff
  bool IsPictureInPictureSupported(CefRefPtr<CefBrowser>) override;
  void OnPictureInPictureChange(CefRefPtr<CefBrowser>, bool aActive,
                                bool aPlaying,
                                const CefSize& aVideoSize) override;
  void OnPictureInPicturePaint(CefRefPtr<CefBrowser>, const void* aBuffer,
                               int aW, int aH) override;
#endif

  // CefLifeSpanHandler
  bool OnBeforePopup(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>, int aPopupId,
                     const CefString& aUrl, const CefString& aFrameName,
                     cef_window_open_disposition_t aDisposition, bool aUserGesture,
                     const CefPopupFeatures&, CefWindowInfo& aWindowInfo,
                     CefRefPtr<CefClient>& aClient,
                     CefBrowserSettings& aSettings,
                     CefRefPtr<CefDictionaryValue>&,
                     bool* aNoJavascriptAccess) override;
  void OnBeforePopupAborted(CefRefPtr<CefBrowser>, int aPopupId) override;
  void OnAfterCreated(CefRefPtr<CefBrowser> aBrowser) override;
  bool DoClose(CefRefPtr<CefBrowser>) override { return mUI->OnDoClose(); }
  void OnBeforeClose(CefRefPtr<CefBrowser> aBrowser) override;

  // CefFrameHandler
  void OnFrameCreated(CefRefPtr<CefBrowser>,
                      CefRefPtr<CefFrame> aFrame) override;

  // CefLoadHandler
  void OnLoadingStateChange(CefRefPtr<CefBrowser>, bool aLoading,
                            bool aCanGoBack, bool aCanGoForward) override;
  void OnLoadError(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame,
                   ErrorCode aCode, const CefString& aText,
                   const CefString& aUrl) override;

  // CefDisplayHandler
  void OnAddressChange(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame,
                       const CefString& aUrl) override;
  void OnTitleChange(CefRefPtr<CefBrowser>, const CefString& aTitle) override;
  bool OnAutoResize(CefRefPtr<CefBrowser>, const CefSize& aSize) override;
  void OnFaviconURLChange(CefRefPtr<CefBrowser>,
                          const std::vector<CefString>& aUrls) override;
  void OnStatusMessage(CefRefPtr<CefBrowser>, const CefString& aText) override;
  void OnLoadingProgressChange(CefRefPtr<CefBrowser>, double aProgress) override;
  bool OnCursorChange(CefRefPtr<CefBrowser>, CefCursorHandle,
                      cef_cursor_type_t aType, const CefCursorInfo&) override;
  bool OnConsoleMessage(CefRefPtr<CefBrowser>, cef_log_severity_t,
                        const CefString& aMessage, const CefString& aSource,
                        int aLine) override;
#ifdef CEF_HAS_MEDIA_SESSION  // our cef-media-session.diff
  void OnAudibleStateChange(CefRefPtr<CefBrowser>, bool aAudible) override;
  void OnMediaSessionChange(CefRefPtr<CefBrowser>,
                            CefRefPtr<CefDictionaryValue> aState) override;
#endif

  void OnMediaAccessChange(CefRefPtr<CefBrowser>, bool aVideo,
                           bool aAudio) override {
    mUI->MediaAccessChanged(aVideo, aAudio);
  }

  bool OnTooltip(CefRefPtr<CefBrowser>, CefString& aText) override {
    mUI->Tooltip(aText);
    return true;
  }
  void OnTextSelectionChanged(CefRefPtr<CefBrowser>, const CefString& aText,
                              const CefRange&) override {
    mUI->SelectionChanged(aText);
  }

  void OnFullscreenModeChange(CefRefPtr<CefBrowser>, bool aOn) override {
    mUI->FullscreenChanged(aOn);
  }

  // CefPermissionHandler: answered by HostUI.
  bool OnRequestMediaAccessPermission(
      CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>, const CefString& aOrigin,
      uint32_t aPermissions,
      CefRefPtr<CefMediaAccessCallback> aCallback) override {
    return mUI->AskMediaAccess(aOrigin, aPermissions, aCallback);
  }
  bool OnShowPermissionPrompt(
      CefRefPtr<CefBrowser>, uint64_t aPromptId, const CefString& aOrigin,
      uint32_t aPermissions,
      CefRefPtr<CefPermissionPromptCallback> aCallback) override {
    return mUI->AskPermission(aPromptId, aOrigin, aPermissions, aCallback);
  }
  void OnDismissPermissionPrompt(CefRefPtr<CefBrowser>, uint64_t aPromptId,
                                 cef_permission_request_result_t) override {
    mUI->PermissionPromptGone(aPromptId);
  }

  // CefRequestHandler
  bool OnBeforeBrowse(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame,
                      CefRefPtr<CefRequest> aRequest, bool aUserGesture,
                      bool aIsRedirect) override;
  CefRefPtr<CefResourceRequestHandler> GetResourceRequestHandler(
      CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>, CefRefPtr<CefRequest> aRequest,
      bool aIsNavigation, bool, const CefString&, bool&) override;
  bool OnOpenURLFromTab(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>,
                        const CefString& aUrl,
                        cef_window_open_disposition_t aDisposition,
                        bool aUserGesture) override;
  void OnRenderProcessTerminated(CefRefPtr<CefBrowser>, TerminationStatus aStatus,
                                 int aErrorCode,
                                 const CefString& aErrorString) override;

  // CefContextMenuHandler: no native menu; Gecko draws it from CONTEXT_MENU
  // and answers CONTEXT_MENU_COMMAND.
  bool RunContextMenu(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame,
                      CefRefPtr<CefContextMenuParams> aParams,
                      CefRefPtr<CefMenuModel>,
                      CefRefPtr<CefRunContextMenuCallback> aCallback) override;

#if defined(CEF_HAS_DEVICE_CHOOSER)
  // Gecko draws the device picker (HostDevices.h).
  bool OnShowDeviceChooser(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>,
                           cef_device_chooser_type_t aType,
                           const CefString& aOrigin,
                           CefRefPtr<CefDeviceChooser> aChooser) override;
#endif

 private:
  void SendHistory();
  void SendNewWindowRequest(uint32_t aRequestId, const std::string& aUrl,
                            cef_window_open_disposition_t aDisposition, bool aGesture);
  uint32_t CefModifiers(uint32_t aDom) const;
  int DeviceW() const;
  int DeviceH() const;
  // Drops an unanswered context menu; tells Gecko when aNotify.
  void CancelContextMenu(bool aNotify, const char* aWhy);
  // A new tab for aUrl with no opener (ctrl-click, view-source).
  void RequestNewTab(const std::string& aUrl,
                     cef_window_open_disposition_t aDisposition, bool aGesture);

 public:
  // A new window (created by CEF for window.open) that Gecko adopted as
  // aViewId, or closed when aViewId is 0.
  void Adopt(uint32_t aViewId);
  // Marks this view as a new window waiting for NEW_WINDOW_REPLY aRequestId.
  void SetPendingWindow(uint32_t aRequestId, CefRefPtr<CefRequestContext> aCtx);

 private:

  uint32_t mViewId;
  CefRefPtr<HostUI> mUI;  // dialogs, downloads, permissions, find, ...
  ViewParams mParams;
  int mCaptureHeight = 0;  // CSS px, 0: the view's own
  bool mCapturing = false;
  CefRefPtr<CefBrowser> mBrowser;
  CefRefPtr<CefRequestContext> mContext;
  std::string mRedirectFrom, mRedirectTo;  // IO thread only
  bool mCloseRequested = false;
  bool mActive = true;
  bool mFocused = false;
  std::string mPendingLoad;
  double mPendingZoom = 0;
  bool mHasPendingZoom = false;
  int mPendingMuted = -1;
  CefSize mMaxAutoSize;  // of an extension popup; empty for other views

  ShmLayer mShm[2];
  DmabufLayer mDmabuf[2];
  ShmLayer mPip;  // the picture-in-picture video
  ShmLayer mArtwork;  // the media session's image, freed once acked
  std::string mArtworkUrl;  // of the last MEDIA_SESSION
  bool mShared = false;
  bool mPopupShown = false;

  uint32_t mButtons = 0;  // held mouse buttons, CEF flags
  bool mComposing = false;
  bool mCrossDocPending = false;
  std::string mLastUrl;
  int64_t mLastSecurity = -1;  // last SECURITY_STATE sent
  std::string mLastTitle;
  std::string mLastHistory;

  bool mLastCursorSet = false;
  std::string mLastCursor;

  // A new window waiting to be adopted: its NEW_WINDOW_REQUEST id, and what
  // to do once the browser exists if the reply came first (-1: nothing yet).
  uint32_t mPendingRequestId = 0;
  int64_t mAdoptAs = -1;

  // The DevTools view of this view (SHOW_DEVTOOLS), 0 for none. The view
  // itself is in the registry under that id while it is open.
  uint32_t mDevToolsId = 0;
  // Set on a DevTools view: the view it inspects.
  uint32_t mInspectedId = 0;

  // Off until A11Y_ENABLE.
  CefRefPtr<HostAccessibility> mAccessibility = new HostAccessibility();

  // The context menu Gecko hasn't answered yet (mMenuRequestId 0: none).
  uint32_t mMenuRequestId = 0;
  CefRefPtr<CefRunContextMenuCallback> mMenuCallback;
  CefRefPtr<CefFrame> mMenuFrame;
  std::string mMenuMisspelled;
  std::string mMenuPageUrl;
  DeviceChooserSlot mChooser;

  IMPLEMENT_REFCOUNTING(HostView);
};

// The view registry and request contexts (HostView.cpp).
CefRefPtr<HostView> FindView(uint32_t aViewId);
void ForEachView(const std::function<void(HostView*)>& aThen);
void CreateView(uint32_t aViewId, const ViewParams& aParams,
                const std::string& aUrl);
void CloseView(uint32_t aViewId);
void CloseAllViews();
size_t LiveBrowserCount();
// For browsers that aren't views: +1 before creating, -1 once closed.
void CountBrowser(int aDelta);
CefRefPtr<CefRequestContext> RequestContextFor(uint32_t aId, bool aPrivate);
// Runs aThen once the context exists and has Zen's settings.
void WhenReady(CefRefPtr<CefRequestContext> aContext,
               std::function<void()> aThen);
void ApplyPolicyToAllContexts();
// Which of Gecko's containers a request context is.
bool FindContext(CefRefPtr<CefRequestContext> aContext, uint32_t& aId,
                 bool& aPrivate);
// What Gecko's permission store says about a site, for every context of that
// kind, now or later (cef_content_setting_types_t and _values_t).
void SetSiteSetting(bool aPrivate, const std::string& aUrl, int aType,
                    int aValue);
// Closes a browser whose view is gone and which only finished downloads.
void CloseIfLingering(int aBrowserId);
void HandleNewWindowReply(uint32_t aOpenerId, const DhyanaNewWindowReply& aReply);

}  // namespace dhyana

#endif
