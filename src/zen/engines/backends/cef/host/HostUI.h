/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Browser UI of one Blink view: everything Gecko draws or decides for the
// page over UI_EVENT / UI_COMMAND (../HOST_PROTOCOL.md, "Browser UI").
// UI thread only.

#ifndef DhyanaHostUI_h
#define DhyanaHostUI_h

#include <stdint.h>

#include <chrono>
#include <deque>
#include <functional>
#include <map>
#include <string>

#include "include/cef_client.h"
#include "include/cef_values.h"

namespace dhyana {

class HostView;

using UIDict = CefRefPtr<CefDictionaryValue>;

// Sends {"type": aType, ...aBody} as UI_EVENT. aBody may be null. False if
// Gecko doesn't take UI events, or the text is too long.
bool SendUI(uint32_t aViewId, const char* aType, UIDict aBody = nullptr);

// One UI_COMMAND datagram; runs the command once its last piece is here.
void OnUICommandPiece(uint32_t aViewId, uint32_t aFlags,
                      const std::string& aText);
// Forgets a half-received command of a closed view.
void ForgetUICommands(uint32_t aViewId);

// The CEF handlers behind a HostView's browser UI. The view owns it and
// calls Detach() before it goes away; CEF may hold it longer.
class HostUI final : public CefJSDialogHandler,
                     public CefDialogHandler,
                     public CefDownloadHandler,
                     public CefFindHandler,
                     public CefPrintHandler,
                     public CefKeyboardHandler {
 public:
  explicit HostUI(HostView* aView) : mView(aView) {}
  void Detach() { mView = nullptr; }

  void Command(const std::string& aType, UIDict aMsg);
  // Drops every unanswered request: the page is going away (navigation,
  // crash, close). Tells Gecko to take its UI down when aNotify.
  void Drop(bool aNotify, const char* aWhy);
  // Gecko navigates: a page stuck in alert() couldn't go away.
  void Navigating() { DropKind("jsDialog", true, "navigating"); }
  // CefLifeSpanHandler::DoClose. True keeps the browser: the close was only
  // Gecko asking whether the page lets go (closeCheck).
  bool OnDoClose();

  // HostView's CefPermissionHandler and CefDisplayHandler
  bool AskMediaAccess(const CefString& aOrigin, uint32_t aPermissions,
                      CefRefPtr<CefMediaAccessCallback> aCallback);
  bool AskPermission(uint64_t aPromptId, const CefString& aOrigin,
                     uint32_t aPermissions,
                     CefRefPtr<CefPermissionPromptCallback> aCallback);
  void PermissionPromptGone(uint64_t aPromptId);
  void MediaAccessChanged(bool aVideo, bool aAudio);
  void FullscreenChanged(bool aOn);
  void Tooltip(const std::string& aText);
  void SelectionChanged(const CefString& aText) { mSelection = aText; }
  // Ctrl+wheel went to the page. Chromium zooms if the page let it through;
  // Gecko's zoom decides instead.
  void CheckWheelZoom(bool aIn);

  // CefJSDialogHandler
  bool OnJSDialog(CefRefPtr<CefBrowser>, const CefString& aOrigin,
                  JSDialogType aType, const CefString& aText,
                  const CefString& aDefault,
                  CefRefPtr<CefJSDialogCallback> aCallback,
                  bool& aSuppress) override;
  bool OnBeforeUnloadDialog(CefRefPtr<CefBrowser>, const CefString&,
                            bool aIsReload,
                            CefRefPtr<CefJSDialogCallback> aCallback) override;
  void OnResetDialogState(CefRefPtr<CefBrowser>) override;

  // CefDialogHandler
  bool OnFileDialog(CefRefPtr<CefBrowser>, FileDialogMode aMode,
                    const CefString& aTitle, const CefString& aDefaultPath,
                    const std::vector<CefString>& aFilters,
                    const std::vector<CefString>& aExtensions,
                    const std::vector<CefString>& aDescriptions,
                    CefRefPtr<CefFileDialogCallback> aCallback) override;

  // CefPrintHandler: window.print() asks Gecko to print the page (savePage).
  void OnPrintStart(CefRefPtr<CefBrowser>) override {}
  void OnPrintSettings(CefRefPtr<CefBrowser>,
                       CefRefPtr<CefPrintSettings> aSettings, bool) override;
  bool OnPrintDialog(CefRefPtr<CefBrowser>, bool,
                     CefRefPtr<CefPrintDialogCallback>) override;
  bool OnPrintJob(CefRefPtr<CefBrowser>, const CefString&, const CefString&,
                  CefRefPtr<CefPrintJobCallback>) override {
    return false;
  }
  void OnPrintReset(CefRefPtr<CefBrowser>) override {}
  CefSize GetPdfPaperSize(CefRefPtr<CefBrowser>, int aPerInch) override {
    return CefSize(aPerInch * 827 / 100, aPerInch * 1169 / 100);  // A4
  }

  // CefKeyboardHandler
  bool OnPreKeyEvent(CefRefPtr<CefBrowser>, const CefKeyEvent& aEvent,
                     CefEventHandle, bool*) override {
    TextInput(aEvent.focus_on_editable_field);
    return false;
  }
  bool OnKeyEvent(CefRefPtr<CefBrowser>, const CefKeyEvent& aEvent,
                  CefEventHandle) override;
  // A keydown that may be a browser shortcut goes to the page. If the page
  // doesn't use it, OnKeyEvent hands it back to Gecko (keyUnhandled).
  void ShortcutSent(int aVK, uint32_t aModifiers, const std::string& aKey,
                    const std::string& aCode);
  // Its keyup. When that comes back, the page has dealt with what was sent
  // before, so it used the shortcuts that didn't (keyUsed).
  void KeyUpSent(int aVK);
  // The same for characters without Ctrl, Alt or Meta, but only "/" and "?",
  // which open Gecko's quick find, and what is typed right after them.
  void TextSent(const std::string& aText, const std::string& aKey,
                const std::string& aCode);
  // Whether a text field has the focus: Gecko turns its IME on and off.
  void TextInput(bool aOn);
  // What dropping here would do (cef_drag_operations_mask_t).
  void DragCursor(int aOp) {
    UIDict body = CefDictionaryValue::Create();
    body->SetInt("op", aOp);
    if (CanAsk()) SendUI(Id(), "dragCursor", body);
  }
  void ImeRange(int aX, int aY, int aW, int aH);
  // Vim navigation's answers from the page's processes (HostNavigation.cpp).
  // False if it isn't one.
  bool NavigationMessage(CefRefPtr<CefFrame> aFrame, CefProcessId aSource,
                         CefRefPtr<CefProcessMessage> aMessage);

  // CefFindHandler
  void OnFindResult(CefRefPtr<CefBrowser>, int, int aCount, const CefRect&,
                    int aActive, bool aFinal) override;

  // CefDownloadHandler (HostDownloads.h)
  bool OnBeforeDownload(CefRefPtr<CefBrowser>, CefRefPtr<CefDownloadItem>,
                        const CefString& aName,
                        CefRefPtr<CefBeforeDownloadCallback>) override;
  void OnDownloadUpdated(CefRefPtr<CefBrowser>, CefRefPtr<CefDownloadItem>,
                         CefRefPtr<CefDownloadItemCallback>) override;

 private:
  // A request Gecko hasn't answered. The callback runs once: from the reply,
  // or with null when the request is dropped.
  struct Request {
    std::string kind;
    std::function<void(UIDict aReply)> answer;
    uint64_t promptId = 0;  // CEF's, for permissions
  };
  // Sends aType with a new id. False (and aAnswer never runs) if Gecko can't
  // be asked.
  bool Ask(const char* aType, UIDict aBody,
           std::function<void(UIDict aReply)> aAnswer, uint64_t aPromptId = 0);
  // Drops one kind of request, or all for null.
  void DropKind(const char* aKind, bool aNotify, const char* aWhy,
                uint64_t aPromptId = 0);

  // savePage: the page as a PDF or as HTML.
  void SavePage(UIDict aMsg);

  uint32_t Id() const;
  // Gecko can be asked about this view.
  bool CanAsk() const;
  CefRefPtr<CefBrowserHost> Host() const;

  HostView* mView;
  std::map<int, Request> mRequests;

  // The closeCheck being run: its id (0: none), and whether the page may
  // show its "Leave page?" dialog.
  void EndCloseCheck(bool aPermit);
  int mCloseCheck = 0;
  bool mCloseCheckPrompt = false;

  struct SentKey {
    int vk;
    uint32_t modifiers;
    std::string key, code;
    char16_t text;  // 0: a shortcut
    bool up = false;
  };
  std::deque<SentKey> mSentKeys;
  // Forgets the first aCount, which the page has dealt with.
  void ForgetSentKeys(size_t aCount);
  // Text is for quick find until then (TextSent).
  std::chrono::steady_clock::time_point mFindTextUntil;
  bool mTextInput = false;

  // Runs a command in the focused frame, in aFrame if it isn't empty, or in
  // every one; for aTell with their list to Gecko first.
  void Navigate(const CefString& aJson, bool aEverywhere,
                const CefString& aFrame, bool aTell);
  // Those a frame may still refuse: id, JSON.
  std::deque<std::pair<int, CefString>> mNavigations;

  bool mWheelZoomPending = false;
  std::string mTooltip;
  CefString mSelection;
  void RunCloseCheck(int aCheckId, int aTries);
  CefString mFindText;
  bool mFindCase = false;
  int mFindCount = 0;  // the last result
  int mFindActive = 0;
  bool mFindDone = false;
  void SendFindResult(int aCount, int aActive, bool aFinal);
  int mFindId = 0;  // Gecko's number for the search that runs

  IMPLEMENT_REFCOUNTING(HostUI);
};

}  // namespace dhyana

#endif
