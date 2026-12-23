/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// One Blink view: a windowless CefBrowser and its CefClient. UI thread only.

#ifndef DhanyaHostView_h
#define DhanyaHostView_h

#include <memory>
#include <functional>
#include <string>

#include "DhanyaHostProtocol.h"
#include "HostDevices.h"
#include "HostFrames.h"
#include "include/cef_client.h"
#include "include/cef_request_context.h"

namespace dhanya {

struct ViewParams {
  double cssWidth = 800, cssHeight = 600, dpr = 1.0;
  uint32_t contextId = 0;
  bool isPrivate = false;
  bool wantsShared = false;
  uint32_t backgroundRGBA = 0xFFFFFFFF;
  uint32_t frameRate = 0;
  // DHANYA_VIEW_EXTERNAL_BEGIN_FRAME: frames only on Gecko's BEGIN_FRAME.
  bool externalBeginFrame = false;
};

class HostView final : public CefClient,
                       public CefRenderHandler,
                       public CefLifeSpanHandler,
                       public CefLoadHandler,
                       public CefDisplayHandler,
                       public CefRequestHandler,
                       public CefContextMenuHandler,
                       public CefDialogHandler,
                       public CefJSDialogHandler,
                       public CefPermissionHandler {
 public:
  // aViewId 0: a new window waiting for Gecko's NEW_WINDOW_REPLY.
  HostView(uint32_t aViewId, const ViewParams& aParams);

  // Messages from Gecko.
  bool Create(const std::string& aUrl, CefRefPtr<CefRequestContext> aContext);
  void Close();
  void LoadURL(const std::string& aUrl);
  void GoBack();
  void GoForward();
  void Stop();
  void Reload(bool aBypassCache);
  void SetSize(double aW, double aH, double aDpr);
  void SetActive(bool aActive);
  void SetFocus(bool aFocused);
  void SetZoom(double aFactor);
  void BeginFrame();
  void SetFrameRate(uint32_t aRate);
  void SetMuted(bool aMuted);
  void Mouse(const DhanyaMouse& aMouse);
  void Wheel(const DhanyaWheel& aWheel);
  void Key(const DhanyaKey& aKey, const std::string& aKeyName,
           const std::string& aCode, const std::string& aText);
  void ImeSetComposition(const std::string& aText, int aCursor);
  void ImeCommit(const std::string& aText);
  void ImeCancel();
  void FrameAck(const DhanyaFrameAck& aAck);
  void ContextMenuCommand(const DhanyaContextMenuCommand& aCmd,
                          const std::string& aArg);
  void DeviceChooserReply(const DhanyaDeviceChooserReply& aReply) {
    mChooser.Reply(aReply);
  }
  void ShowDevTools(const DhanyaShowDevTools& aMsg);
  void CloseDevTools();

  uint32_t Id() const { return mViewId; }
  bool HasBrowser() const { return !!mBrowser; }
  CefRefPtr<CefBrowser> Browser() const { return mBrowser; }
  CefRefPtr<CefRequestContext> Context() const { return mContext; }

  // CefClient
  CefRefPtr<CefRenderHandler> GetRenderHandler() override { return this; }
  CefRefPtr<CefLifeSpanHandler> GetLifeSpanHandler() override { return this; }
  CefRefPtr<CefLoadHandler> GetLoadHandler() override { return this; }
  CefRefPtr<CefDisplayHandler> GetDisplayHandler() override { return this; }
  CefRefPtr<CefRequestHandler> GetRequestHandler() override { return this; }
  CefRefPtr<CefContextMenuHandler> GetContextMenuHandler() override {
    return this;
  }
  CefRefPtr<CefDialogHandler> GetDialogHandler() override { return this; }
  CefRefPtr<CefJSDialogHandler> GetJSDialogHandler() override { return this; }
  CefRefPtr<CefPermissionHandler> GetPermissionHandler() override {
    return this;
  }

  // CefRenderHandler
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
  void OnBeforeClose(CefRefPtr<CefBrowser> aBrowser) override;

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
  void OnFaviconURLChange(CefRefPtr<CefBrowser>,
                          const std::vector<CefString>& aUrls) override;
  void OnStatusMessage(CefRefPtr<CefBrowser>, const CefString& aText) override;
  void OnLoadingProgressChange(CefRefPtr<CefBrowser>, double aProgress) override;
  bool OnCursorChange(CefRefPtr<CefBrowser>, CefCursorHandle,
                      cef_cursor_type_t aType, const CefCursorInfo&) override;
  bool OnConsoleMessage(CefRefPtr<CefBrowser>, cef_log_severity_t,
                        const CefString& aMessage, const CefString& aSource,
                        int aLine) override;

  // CefRequestHandler
  bool OnBeforeBrowse(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame,
                      CefRefPtr<CefRequest> aRequest, bool aUserGesture,
                      bool aIsRedirect) override;
  CefRefPtr<CefResourceRequestHandler> GetResourceRequestHandler(
      CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> aFrame, CefRefPtr<CefRequest>,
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

  // CefDialogHandler / CefJSDialogHandler: placeholders until the M5 dialog
  // delegate exists. Never let CEF try to open native windows.
  bool OnFileDialog(CefRefPtr<CefBrowser>, FileDialogMode, const CefString&,
                    const CefString&, const std::vector<CefString>&,
                    const std::vector<CefString>&,
                    const std::vector<CefString>&,
                    CefRefPtr<CefFileDialogCallback> aCallback) override;
  bool OnJSDialog(CefRefPtr<CefBrowser>, const CefString&, JSDialogType aType,
                  const CefString&, const CefString&,
                  CefRefPtr<CefJSDialogCallback> aCallback,
                  bool& aSuppress) override;
#if defined(CEF_HAS_DEVICE_CHOOSER)
  // CefPermissionHandler: Gecko draws the device picker (HostDevices.h).
  // Other permission requests keep CEF's defaults.
  bool OnShowDeviceChooser(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>,
                           cef_device_chooser_type_t aType,
                           const CefString& aOrigin,
                           CefRefPtr<CefDeviceChooser> aChooser) override;
#endif

  bool OnBeforeUnloadDialog(CefRefPtr<CefBrowser>, const CefString&, bool,
                            CefRefPtr<CefJSDialogCallback> aCallback) override;

 private:
  void SendHistory();
  void SendNewWindowRequest(uint32_t aRequestId, const std::string& aUrl,
                            cef_window_open_disposition_t aDisposition, bool aGesture);
  uint32_t CefModifiers(uint32_t aDom) const;
  int DeviceW() const;
  int DeviceH() const;
  bool Live() const { return mViewId != 0 && !mCloseRequested; }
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
  ViewParams mParams;
  CefRefPtr<CefBrowser> mBrowser;
  CefRefPtr<CefRequestContext> mContext;
  bool mCloseRequested = false;
  bool mActive = true;
  bool mFocused = false;
  std::string mPendingLoad;
  double mPendingZoom = 0;
  bool mHasPendingZoom = false;
  int mPendingMuted = -1;

  ShmLayer mShm[2];
  DmabufLayer mDmabuf[2];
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
void HandleNewWindowReply(uint32_t aOpenerId, const DhanyaNewWindowReply& aReply);

}  // namespace dhanya

#endif
