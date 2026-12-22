#pragma once

#include "include/cef_client.h"
#include "include/cef_permission_handler.h"

class SpikeClient : public CefClient,
                    public CefRenderHandler,
                    public CefLifeSpanHandler,
                    public CefLoadHandler,
                    public CefDisplayHandler,
                    public CefPermissionHandler,
                    public CefDialogHandler,
                    public CefJSDialogHandler,
                    public CefRequestHandler {
 public:
  // Logical (DIP) view size and device scale factor.
  void SetViewSize(int w, int h, float scale);

  CefRefPtr<CefRenderHandler> GetRenderHandler() override { return this; }
  CefRefPtr<CefLifeSpanHandler> GetLifeSpanHandler() override { return this; }
  CefRefPtr<CefLoadHandler> GetLoadHandler() override { return this; }
  CefRefPtr<CefDisplayHandler> GetDisplayHandler() override { return this; }
  CefRefPtr<CefPermissionHandler> GetPermissionHandler() override { return this; }
  CefRefPtr<CefDialogHandler> GetDialogHandler() override { return this; }
  CefRefPtr<CefJSDialogHandler> GetJSDialogHandler() override { return this; }
  CefRefPtr<CefRequestHandler> GetRequestHandler() override { return this; }

  // CefRenderHandler
  void GetViewRect(CefRefPtr<CefBrowser>, CefRect& rect) override;
  bool GetScreenInfo(CefRefPtr<CefBrowser>, CefScreenInfo& info) override;
  bool GetScreenPoint(CefRefPtr<CefBrowser>, int x, int y, int& sx,
                      int& sy) override;
  void OnPopupShow(CefRefPtr<CefBrowser>, bool show) override;
  void OnPopupSize(CefRefPtr<CefBrowser>, const CefRect& rect) override;
  void OnPaint(CefRefPtr<CefBrowser>, PaintElementType type,
               const RectList& dirty, const void* buffer, int w,
               int h) override;
  void OnAcceleratedPaint(CefRefPtr<CefBrowser>, PaintElementType type,
                          const RectList& dirty,
                          const CefAcceleratedPaintInfo& info) override;
  void OnImeCompositionRangeChanged(CefRefPtr<CefBrowser>,
                                    const CefRange& range,
                                    const RectList& bounds) override;
  void OnTextSelectionChanged(CefRefPtr<CefBrowser>, const CefString& text,
                              const CefRange& range) override;
  void OnVirtualKeyboardRequested(CefRefPtr<CefBrowser>,
                                  TextInputMode mode) override;

  // CefLifeSpanHandler
  bool OnBeforePopup(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>, int popup_id,
                     const CefString& target_url, const CefString&,
                     CefLifeSpanHandler::WindowOpenDisposition, bool, const CefPopupFeatures&,
                     CefWindowInfo&, CefRefPtr<CefClient>&, CefBrowserSettings&,
                     CefRefPtr<CefDictionaryValue>&, bool*) override;
  void OnAfterCreated(CefRefPtr<CefBrowser> browser) override;
  void OnBeforeClose(CefRefPtr<CefBrowser> browser) override;

  // CefLoadHandler
  void OnLoadEnd(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> frame,
                 int http_status) override;
  void OnLoadError(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> frame,
                   ErrorCode code, const CefString& text,
                   const CefString& url) override;

  // CefDisplayHandler
  bool OnConsoleMessage(CefRefPtr<CefBrowser>, cef_log_severity_t level,
                        const CefString& message, const CefString& source,
                        int line) override;
  void OnAddressChange(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> frame,
                       const CefString& url) override;
  void OnTitleChange(CefRefPtr<CefBrowser>, const CefString& title) override;
  bool OnCursorChange(CefRefPtr<CefBrowser>, CefCursorHandle,
                      cef_cursor_type_t type, const CefCursorInfo&) override;

  // CefPermissionHandler
  bool OnRequestMediaAccessPermission(
      CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>, const CefString& origin,
      uint32_t requested,
      CefRefPtr<CefMediaAccessCallback> callback) override;
  bool OnShowPermissionPrompt(
      CefRefPtr<CefBrowser>, uint64_t prompt_id, const CefString& origin,
      uint32_t requested,
      CefRefPtr<CefPermissionPromptCallback> callback) override;
  void OnDismissPermissionPrompt(CefRefPtr<CefBrowser>, uint64_t prompt_id,
                                 cef_permission_request_result_t) override;

  // CefDialogHandler
  bool OnFileDialog(CefRefPtr<CefBrowser>, FileDialogMode, const CefString&,
                    const CefString&, const std::vector<CefString>&,
                    const std::vector<CefString>&,
                    const std::vector<CefString>&,
                    CefRefPtr<CefFileDialogCallback>) override;

  // CefJSDialogHandler
  bool OnJSDialog(CefRefPtr<CefBrowser>, const CefString& origin_url,
                  JSDialogType, const CefString& message, const CefString&,
                  CefRefPtr<CefJSDialogCallback> cb, bool&) override;

  // CefRequestHandler
  void OnRenderProcessTerminated(CefRefPtr<CefBrowser>, TerminationStatus,
                                 int error_code,
                                 const CefString& error_string) override;

 private:
  int view_w_ = 1024, view_h_ = 768;
  float scale_ = 1.0f;
  int accel_frames_ = 0, cpu_frames_ = 0, accel_dumped_ = 0, cpu_dumped_ = 0;
  int64_t last_frame_us_ = 0;

  IMPLEMENT_REFCOUNTING(SpikeClient);
};
