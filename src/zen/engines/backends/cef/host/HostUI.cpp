/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "HostUI.h"

#include <stdio.h>

#include <algorithm>
#include <vector>

#include "DhyanaHostProtocol.h"
#include "HostCommon.h"
#include "HostDownloads.h"
#include "HostDrag.h"
#include "HostExtensions.h"
#include "HostNotifications.h"
#include "HostStandIns.h"
#include "HostView.h"
#include "include/base/cef_callback.h"
#include "include/cef_devtools_message_observer.h"
#include "include/cef_parser.h"
#include "include/cef_registration.h"
#include "include/cef_task.h"
#include "include/wrapper/cef_closure_task.h"

namespace dhyana {

// ---------------------------------------------------------------------------
// The channel

namespace {

// Commands whose last piece hasn't come yet, by view.
HOST_GLOBAL std::map<uint32_t, std::string> gPieces;

void RunCommand(uint32_t aViewId, const std::string& aText) {
  CefRefPtr<CefValue> value =
      CefParseJSON(aText.data(), aText.size(), JSON_PARSER_RFC);
  if (!value || value->GetType() != VTYPE_DICTIONARY) {
    Log(0, "UI command for view %u is not a JSON object", aViewId);
    return;
  }
  UIDict msg = value->GetDictionary();
  std::string type = msg->GetString("type").ToString();
  Log(1, "view %u: UI command %s", aViewId, type.c_str());
  if (!aViewId) {
    if (type == "siteSettings") {
      CefRefPtr<CefListValue> list = msg->GetList("settings");
      for (size_t i = 0; list && i < list->GetSize(); ++i) {
        UIDict s = list->GetDictionary(i);
        SetSiteSetting(s->GetBool("isPrivate"), s->GetString("url"),
                       s->GetInt("setting"), s->GetInt("value"));
      }
    } else if (type == "features") {
      UIDict features = CefDictionaryValue::Create();
      features->SetBool("notifications", kHasNotifications);
      features->SetBool("extensions", kExtensionsSupported);
#ifdef CEF_HAS_WINDOWLESS_DIALOGS
      features->SetBool("windowlessDialogs", true);
#endif
      SendUI(0, "features", features);
    } else if (!DownloadCommand(type, msg) && !NotificationCommand(type, msg) &&
               !ExtensionCommand(type, msg)) {
      Log(0, "unknown UI command %s", type.c_str());
    }
    return;
  }
  CefRefPtr<HostView> view = FindView(aViewId);
  if (!view) {
    Log(1, "UI command %s for unknown view %u", type.c_str(), aViewId);
    return;
  }
  if (!ExtensionViewCommand(view.get(), type, msg)) {
    view->UI()->Command(type, msg);
  }
}

}  // namespace

bool SendUI(uint32_t aViewId, const char* aType, UIDict aBody) {
  if (!(gConfig.geckoFlags & DHYANA_GECKO_UI)) return false;
  // A copy: a dictionary CEF handed us may be read-only.
  UIDict body = aBody ? aBody->Copy(false) : CefDictionaryValue::Create();
  body->SetString("type", aType);
  CefRefPtr<CefValue> value = CefValue::Create();
  value->SetDictionary(body);
  std::string text = CefWriteJSON(value, JSON_WRITER_DEFAULT).ToString();
  if (text.empty() || text.size() > DHYANA_UI_MAX_TEXT) {
    Log(0, "view %u: UI event %s of %zu bytes dropped", aViewId, aType,
        text.size());
    return false;
  }
  Log(1, "view %u: UI event %s (%zu bytes)", aViewId, aType, text.size());
  for (size_t pos = 0; pos < text.size();) {
    size_t end = pos + DHYANA_UI_MAX_PIECE;
    if (end >= text.size()) {
      end = text.size();
    } else {
      while ((uint8_t(text[end]) & 0xC0) == 0x80) --end;
    }
    DhyanaUI head{end < text.size() ? DHYANA_UI_MORE : 0u};
    if (!Msg(DHYANA_MSG_UI_EVENT, aViewId)
             .Struct(head)
             .Str(text.substr(pos, end - pos))
             .Send()) {
      return false;
    }
    pos = end;
  }
  return true;
}

void OnUICommandPiece(uint32_t aViewId, uint32_t aFlags,
                      const std::string& aText) {
  std::string& text = gPieces[aViewId];
  text += aText;
  if (text.size() > DHYANA_UI_MAX_TEXT) {
    Log(0, "UI command for view %u is too long", aViewId);
    gPieces.erase(aViewId);
    return;
  }
  if (aFlags & DHYANA_UI_MORE) return;
  std::string whole = std::move(text);
  gPieces.erase(aViewId);
  RunCommand(aViewId, whole);
}

void ForgetUICommands(uint32_t aViewId) { gPieces.erase(aViewId); }

// ---------------------------------------------------------------------------
// HostUI

uint32_t HostUI::Id() const { return mView ? mView->Id() : 0; }

bool HostUI::CanAsk() const {
  return mView && mView->Live() && (gConfig.geckoFlags & DHYANA_GECKO_UI);
}

CefRefPtr<CefBrowserHost> HostUI::Host() const {
  CefRefPtr<CefBrowser> browser = mView ? mView->Browser() : nullptr;
  return browser ? browser->GetHost() : nullptr;
}

void HostUI::Command(const std::string& aType, UIDict aMsg) {
  if (aType == "reply") {
    int id = aMsg->GetInt("id");
    auto it = mRequests.find(id);
    if (it == mRequests.end()) {
      Log(1, "view %u: late reply to UI request %d", Id(), id);
      return;
    }
    Request request = std::move(it->second);
    mRequests.erase(it);
    request.answer(aMsg);
  } else if (aType == "closeCheck") {
    mCloseCheck = aMsg->GetInt("checkId");
    mCloseCheckPrompt = aMsg->GetBool("prompt");
    RunCloseCheck(mCloseCheck, 0);
  } else if (aType == "downloadUrl") {
    if (mView && mView->Browser()) {
      StartDownload(mView->Browser(), aMsg->GetString("url"),
                    aMsg->GetInt("token"));
    }
  } else if (aType == "find") {
    if (CefRefPtr<CefBrowserHost> host = Host()) {
      CefString text = aMsg->GetString("text");
      bool matchCase = aMsg->GetBool("matchCase");
      bool same = mFindId && !aMsg->GetBool("again") && text == mFindText &&
                  matchCase == mFindCase;
      mFindId = aMsg->GetInt("findId");
      if (same) {
        // Chromium would go to the next match. If the search still runs, its
        // results come with the new id.
        if (mFindDone) SendFindResult(mFindCount, mFindActive, true);
        return;
      }
      mFindDone = false;
      mFindText = text;
      mFindCase = matchCase;
      // The last argument also means "select a match"; Chromium starts a new
      // search by itself when the text changes.
      host->Find(text, aMsg->GetBool("forward"), matchCase, true);
    }
  } else if (aType == "stopFind") {
    mFindId = 0;
    if (CefRefPtr<CefBrowserHost> host = Host()) {
      host->StopFinding(!aMsg->GetBool("keepSelection"));
    }
  } else if (aType == "navigate") {
    Navigate(aMsg->GetString("command"), aMsg->GetBool("everywhere"),
             aMsg->GetString("frame"), aMsg->GetBool("tell"));
  } else if (aType == "devToolsPanel") {
    if (mView) mView->ShowDevToolsPanel(aMsg->GetString("panel").ToString());
  } else if (aType == "savePage") {
    SavePage(aMsg);
  } else if (aType == "standIn") {
    if (mView) {
      SendToStandIn(*mView, aMsg->GetString("frame"), aMsg->GetString("json"));
    }
  } else if (aType == "getSelection") {
    UIDict body = CefDictionaryValue::Create();
    // For the find bar, which takes 150 characters at most.
    std::u16string text = mSelection.ToString16().substr(0, 1000);
    body->SetString("text", text);
    SendUI(Id(), "selection", body);
  } else if (aType == "exitFullscreen") {
    if (CefRefPtr<CefBrowserHost> host = Host()) host->ExitFullscreen(true);
  } else if (aType == "setGeolocation") {
    // Chromium has no location provider of its own here: Gecko's is used.
    if (CefRefPtr<CefBrowserHost> host = Host()) {
      UIDict position = CefDictionaryValue::Create();
      if (aMsg->HasKey("latitude")) {
        for (const char* key : {"latitude", "longitude", "accuracy"}) {
          position->SetDouble(key, aMsg->GetDouble(key));
        }
      }
      host->ExecuteDevToolsMethod(
          0,
          aMsg->GetBool("clear") ? "Emulation.clearGeolocationOverride"
                                 : "Emulation.setGeolocationOverride",
          position);
    }
  } else if (aType == "refuseAll") {
    // Nobody in Gecko handles this view's UI (a DevTools view).
    Drop(false, "refused by Gecko");
  } else if (!DragCommand(mView, aType, aMsg)) {
    Log(0, "view %u: unknown UI command %s", Id(), aType.c_str());
  }
}

bool HostUI::Ask(const char* aType, UIDict aBody,
                 std::function<void(UIDict)> aAnswer, uint64_t aPromptId) {
  if (!CanAsk()) return false;
  static int sNextId = 0;
  int id = ++sNextId;
  aBody->SetInt("id", id);
  if (!SendUI(Id(), aType, aBody)) return false;
  mRequests[id] = Request{aType, std::move(aAnswer), aPromptId};
  return true;
}

void HostUI::DropKind(const char* aKind, bool aNotify, const char* aWhy,
                      uint64_t aPromptId) {
  // Answers may add or drop requests: take ours out first.
  std::map<int, Request> dropped;
  for (auto it = mRequests.begin(); it != mRequests.end();) {
    if ((!aKind || it->second.kind == aKind) &&
        (!aPromptId || it->second.promptId == aPromptId)) {
      dropped[it->first] = std::move(it->second);
      it = mRequests.erase(it);
    } else {
      ++it;
    }
  }
  for (auto& [id, request] : dropped) {
    Log(1, "view %u: %s %d dropped (%s)", Id(), request.kind.c_str(), id, aWhy);
    if (aNotify) {
      UIDict body = CefDictionaryValue::Create();
      body->SetInt("id", id);
      SendUI(Id(), "requestClosed", body);
    }
    request.answer(nullptr);
  }
}

void HostUI::Drop(bool aNotify, const char* aWhy) {
  CefRefPtr<HostUI> grip = this;
  DropKind(nullptr, aNotify, aWhy);
}

// --- Dialogs

namespace {

class Later final : public CefTask {
 public:
  explicit Later(std::function<void()> aRun) : mRun(std::move(aRun)) {}
  void Execute() override { mRun(); }

 private:
  std::function<void()> mRun;
  IMPLEMENT_REFCOUNTING(Later);
};

constexpr size_t kMaxDialogText = 100000;  // UTF-16 units

CefString Capped(const CefString& aText) {
  std::u16string s = aText.ToString16();
  if (s.size() > kMaxDialogText) s.resize(kMaxDialogText);
  return s;
}
}  // namespace

bool HostUI::OnJSDialog(CefRefPtr<CefBrowser>, const CefString& aOrigin,
                        JSDialogType aType, const CefString& aText,
                        const CefString& aDefault,
                        CefRefPtr<CefJSDialogCallback> aCallback, bool&) {
  UIDict body = CefDictionaryValue::Create();
  body->SetString("kind", aType == JSDIALOGTYPE_ALERT     ? "alert"
                          : aType == JSDIALOGTYPE_CONFIRM ? "confirm"
                                                          : "prompt");
  body->SetString("url", aOrigin);
  body->SetString("text", Capped(aText));
  body->SetString("value", Capped(aDefault));
  bool asked = Ask("jsDialog", body, [aCallback](UIDict aReply) {
    aCallback->Continue(aReply && aReply->GetBool("ok"),
                        aReply ? aReply->GetString("value") : CefString());
  });
  // With nobody to ask, alert() is acknowledged and the others are refused.
  if (!asked) aCallback->Continue(aType == JSDIALOGTYPE_ALERT, CefString());
  return true;
}

bool HostUI::OnBeforeUnloadDialog(CefRefPtr<CefBrowser>, const CefString&,
                                  bool aIsReload,
                                  CefRefPtr<CefJSDialogCallback> aCallback) {
  bool closing = mCloseCheck != 0;
  if (closing && !mCloseCheckPrompt) {
    EndCloseCheck(false);
    aCallback->Continue(false, CefString());
    return true;
  }
  UIDict body = CefDictionaryValue::Create();
  body->SetBool("isReload", aIsReload);
  body->SetBool("closing", closing);
  CefRefPtr<HostUI> self = this;
  int check = mCloseCheck;
  bool asked = Ask("beforeUnload", body, [self, aCallback, check](UIDict aReply) {
    // Dropped: the page is going away, or nobody can answer.
    bool leave = !aReply || aReply->GetBool("ok");
    // Not a check that began while the page asked about something else (a
    // navigation): that one still has to ask, see RunCloseCheck.
    if (!leave && check && check == self->mCloseCheck) {
      self->EndCloseCheck(false);
    }
    aCallback->Continue(leave, CefString());  // DoClose may follow
  });
  if (!asked) aCallback->Continue(true, CefString());
  return true;
}

void HostUI::OnResetDialogState(CefRefPtr<CefBrowser>) {
  // Also called after every answered dialog; then there is none left.
  DropKind("jsDialog", true, "dialogs reset");
  DropKind("beforeUnload", true, "dialogs reset");
}

void HostUI::RunCloseCheck(int aCheckId, int aTries) {
  if (mCloseCheck != aCheckId) return;  // done
  CefRefPtr<CefBrowserHost> host = Host();
  if (!host) {
    EndCloseCheck(true);
    return;
  }
  // Runs beforeunload, then DoClose or OnBeforeUnloadDialog. Does nothing
  // while a close that was just refused is still being called off, which CEF
  // doesn't report, so try again; that does nothing to a close under way.
  CefRefPtr<HostUI> self = this;
  if (aTries < 20) {
    CefPostDelayedTask(TID_UI, new Later([self, aCheckId, aTries] {
                         self->RunCloseCheck(aCheckId, aTries + 1);
                       }),
                       100);
  }
  host->CloseBrowser(false);  // may end the check
}

void HostUI::EndCloseCheck(bool aPermit) {
  if (!mCloseCheck) return;
  UIDict body = CefDictionaryValue::Create();
  body->SetInt("checkId", mCloseCheck);
  body->SetBool("permit", aPermit);
  mCloseCheck = 0;
  if (CanAsk()) SendUI(Id(), "closeChecked", body);
}

bool HostUI::OnDoClose() {
  if (!mCloseCheck) return false;
  EndCloseCheck(true);
  return true;
}

bool HostUI::OnFileDialog(CefRefPtr<CefBrowser>, FileDialogMode aMode,
                          const CefString& aTitle, const CefString& aDefaultPath,
                          const std::vector<CefString>& aFilters,
                          const std::vector<CefString>& aExtensions,
                          const std::vector<CefString>& aDescriptions,
                          CefRefPtr<CefFileDialogCallback> aCallback) {
  UIDict body = CefDictionaryValue::Create();
  body->SetString("mode", aMode == FILE_DIALOG_OPEN_MULTIPLE ? "openMultiple"
                          : aMode == FILE_DIALOG_OPEN_FOLDER ? "openFolder"
                          : aMode == FILE_DIALOG_SAVE        ? "save"
                                                             : "open");
  body->SetString("title", aTitle);
  // Only a name: the folder is Gecko's choice.
  std::string name = aDefaultPath.ToString();
  body->SetString("name", name.substr(name.rfind('/') + 1));
#ifndef CEF_HAS_WINDOWLESS_DIALOGS
  // Chromium would ask again in a dialog of its own, and crash.
  if (aMode == FILE_DIALOG_OPEN_FOLDER) {
    Log(1, "view %u: this CEF can't upload folders", Id());
    aCallback->Cancel();
    return true;
  }
#endif
  CefRefPtr<CefListValue> accept = CefListValue::Create();
  for (size_t i = 0; i < aFilters.size() && i < 200; ++i) {
    UIDict entry = CefDictionaryValue::Create();
    entry->SetString("type", aFilters[i]);
    if (i < aExtensions.size()) entry->SetString("extensions", aExtensions[i]);
    if (i < aDescriptions.size()) {
      entry->SetString("description", aDescriptions[i]);
    }
    accept->SetDictionary(i, entry);
  }
  body->SetList("accept", accept);
  bool asked = Ask("fileDialog", body, [aCallback](UIDict aReply) {
    std::vector<CefString> paths;
    CefRefPtr<CefListValue> list =
        aReply && aReply->GetBool("ok") ? aReply->GetList("paths") : nullptr;
    for (size_t i = 0; list && i < list->GetSize(); ++i) {
      paths.push_back(list->GetString(i));
    }
    if (paths.empty()) {
      aCallback->Cancel();
    } else {
      aCallback->Continue(paths);
    }
  });
  if (!asked) aCallback->Cancel();
  return true;
}

// --- Permissions

bool HostUI::AskMediaAccess(const CefString& aOrigin, uint32_t aPermissions,
                            CefRefPtr<CefMediaAccessCallback> aCallback) {
  UIDict body = CefDictionaryValue::Create();
  body->SetString("url", aOrigin);
  auto has = [&](uint32_t aBit) { return (aPermissions & aBit) != 0; };
  body->SetBool("microphone", has(CEF_MEDIA_PERMISSION_DEVICE_AUDIO_CAPTURE));
  body->SetBool("camera", has(CEF_MEDIA_PERMISSION_DEVICE_VIDEO_CAPTURE));
  body->SetBool("screenAudio", has(CEF_MEDIA_PERMISSION_DESKTOP_AUDIO_CAPTURE));
  body->SetBool("screen", has(CEF_MEDIA_PERMISSION_DESKTOP_VIDEO_CAPTURE));
  bool asked =
      Ask("mediaAccess", body, [aCallback, aPermissions](UIDict aReply) {
        if (aReply && aReply->GetBool("ok")) {
          aCallback->Continue(aPermissions);  // CEF takes all or nothing
        } else {
          aCallback->Cancel();
        }
      });
  if (!asked) aCallback->Cancel();
  return true;
}

bool HostUI::AskPermission(uint64_t aPromptId, const CefString& aOrigin,
                           uint32_t aPermissions,
                           CefRefPtr<CefPermissionPromptCallback> aCallback) {
  UIDict body = CefDictionaryValue::Create();
  body->SetString("url", aOrigin);
  body->SetInt("types", int(aPermissions));
  bool asked = Ask(
      "permission", body,
      [aCallback](UIDict aReply) {
        // A dropped one is already gone in Chromium; the answer is ignored.
        aCallback->Continue(!aReply               ? CEF_PERMISSION_RESULT_IGNORE
                            : aReply->GetBool("ok") ? CEF_PERMISSION_RESULT_ACCEPT
                                                    : CEF_PERMISSION_RESULT_DENY);
      },
      aPromptId);
  if (!asked) aCallback->Continue(CEF_PERMISSION_RESULT_IGNORE);
  return true;
}

void HostUI::PermissionPromptGone(uint64_t aPromptId) {
  // Also called for our own answers; then the request is gone already.
  CefRefPtr<HostUI> grip = this;
  DropKind("permission", true, "prompt gone", aPromptId);
}

void HostUI::MediaAccessChanged(bool aVideo, bool aAudio) {
  if (!CanAsk()) return;
  UIDict body = CefDictionaryValue::Create();
  body->SetBool("video", aVideo);
  body->SetBool("audio", aAudio);
  SendUI(Id(), "mediaState", body);
}

// --- Fullscreen

void HostUI::FullscreenChanged(bool aOn) {
  UIDict body = CefDictionaryValue::Create();
  body->SetBool("on", aOn);
  if (CanAsk() && SendUI(Id(), "fullscreen", body)) return;
  if (aOn) {
    // Nobody can show it: don't leave the page thinking it is.
    if (CefRefPtr<CefBrowserHost> host = Host()) host->ExitFullscreen(false);
  }
}

// --- Tooltips, find, zoom

void HostUI::Tooltip(const std::string& aText) {
  if (aText == mTooltip || !CanAsk()) return;
  mTooltip = aText;
  UIDict body = CefDictionaryValue::Create();
  body->SetString("text", aText);
  SendUI(Id(), "tooltip", body);
}

void HostUI::OnFindResult(CefRefPtr<CefBrowser>, int, int aCount,
                          const CefRect&, int aActive, bool aFinal) {
  if (!mFindId) return;
  mFindCount = aCount;
  mFindActive = aActive;
  mFindDone = aFinal;
  SendFindResult(aCount, aActive, aFinal);
}

void HostUI::SendFindResult(int aCount, int aActive, bool aFinal) {
  if (!CanAsk()) return;
  UIDict body = CefDictionaryValue::Create();
  body->SetInt("findId", mFindId);
  body->SetInt("total", aCount);
  body->SetInt("current", aActive);
  body->SetBool("final", aFinal);
  SendUI(Id(), "findResult", body);
}

namespace {

}  // namespace

void HostUI::CheckWheelZoom(bool aIn) {
  CefRefPtr<CefBrowserHost> host = Host();
  if (!host || mWheelZoomPending) return;
  mWheelZoomPending = true;
  double before = host->GetZoomLevel();
  CefRefPtr<HostUI> self = this;
  // The page's answer to a wheel event takes a frame or two.
  auto check = [self, before, aIn](bool aLast) {
    CefRefPtr<CefBrowserHost> host = self->Host();
    if (!self->mWheelZoomPending) return;
    if (host && host->GetZoomLevel() != before) {
      self->mWheelZoomPending = false;
      host->SetZoomLevel(before);
      UIDict body = CefDictionaryValue::Create();
      body->SetBool("in", aIn);
      if (self->CanAsk()) SendUI(self->Id(), "wheelZoom", body);
    } else if (aLast || !host) {
      self->mWheelZoomPending = false;
    }
  };
  for (int ms : {30, 80, 200}) {
    CefPostDelayedTask(TID_UI, new Later([check, ms] { check(ms == 200); }),
                       ms);
  }
}

// --- Keyboard and IME

namespace {
constexpr uint32_t kShortcutModifiers = EVENTFLAG_SHIFT_DOWN |
                                        EVENTFLAG_CONTROL_DOWN |
                                        EVENTFLAG_ALT_DOWN |
                                        EVENTFLAG_COMMAND_DOWN;
}

void HostUI::ShortcutSent(int aVK, uint32_t aModifiers, const std::string& aKey,
                          const std::string& aCode) {
  mSentKeys.push_back({aVK, aModifiers & kShortcutModifiers, aKey, aCode, 0});
  if (mSentKeys.size() > 16) mSentKeys.pop_front();
}

void HostUI::KeyUpSent(int aVK) {
  if (std::none_of(mSentKeys.begin(), mSentKeys.end(),
                   [](const SentKey& k) { return !k.text && !k.up; })) {
    return;
  }
  mSentKeys.push_back({aVK, 0, "", "", 0, true});
  if (mSentKeys.size() > 16) mSentKeys.pop_front();
}

void HostUI::ForgetSentKeys(size_t aCount) {
  for (; aCount && !mSentKeys.empty(); --aCount) {
    SentKey sent = mSentKeys.front();
    mSentKeys.pop_front();
    if (sent.text || sent.up || !CanAsk()) continue;
    UIDict body = CefDictionaryValue::Create();
    body->SetString("key", sent.key);
    body->SetString("code", sent.code);
    SendUI(Id(), "keyUsed", body);
  }
}

void HostUI::TextSent(const std::string& aText, const std::string& aKey,
                      const std::string& aCode) {
  std::u16string text = CefString(aText).ToString16();
  if (text.size() != 1) return;
  auto now = std::chrono::steady_clock::now();
  bool opensFind = text[0] == u'/' || text[0] == u'?';
  if (!opensFind && now > mFindTextUntil) return;
  // Longer than the UI waits (ZenEngineKeys), so what it expects comes back,
  // even if this was sent before it heard of the "/".
  mFindTextUntil = now + std::chrono::seconds(3);
  mSentKeys.push_back({0, 0, aKey, aCode, text[0]});
  if (mSentKeys.size() > 16) mSentKeys.pop_front();
}

bool HostUI::OnKeyEvent(CefRefPtr<CefBrowser>, const CefKeyEvent& aEvent,
                        CefEventHandle) {
  // Text is only unused once its keypress is, not its keydown.
  bool isText = aEvent.type == KEYEVENT_CHAR;
  if (aEvent.type == KEYEVENT_KEYUP) {
    for (size_t i = 0; i < mSentKeys.size(); ++i) {
      if (mSentKeys[i].up && mSentKeys[i].vk == aEvent.windows_key_code) {
        ForgetSentKeys(i + 1);
        return true;
      }
    }
    return false;
  }
  if (!isText && aEvent.type != KEYEVENT_RAWKEYDOWN &&
      aEvent.type != KEYEVENT_KEYDOWN) {
    return false;
  }
  if (isText && aEvent.focus_on_editable_field) return false;
  for (size_t i = 0; i < mSentKeys.size(); ++i) {
    const SentKey& sent = mSentKeys[i];
    if (isText
            ? !sent.text || sent.text != aEvent.character
            : sent.text || sent.up || sent.vk != aEvent.windows_key_code ||
                  sent.modifiers != (aEvent.modifiers & kShortcutModifiers)) {
      continue;
    }
    UIDict body = CefDictionaryValue::Create();
    body->SetString("key", mSentKeys[i].key);
    body->SetString("code", mSentKeys[i].code);
    if (isText) body->SetBool("text", true);
    // The page answers in order: it used the ones before.
    ForgetSentKeys(i);
    mSentKeys.pop_front();
    if (CanAsk()) SendUI(Id(), "keyUnhandled", body);
    return true;
  }
  return false;
}

void HostUI::TextInput(bool aOn) {
  if (aOn == mTextInput || !CanAsk()) return;
  mTextInput = aOn;
  UIDict body = CefDictionaryValue::Create();
  body->SetBool("on", aOn);
  SendUI(Id(), "textInput", body);
}

void HostUI::ImeRange(int aX, int aY, int aW, int aH) {
  if (!CanAsk()) return;
  UIDict body = CefDictionaryValue::Create();
  body->SetInt("x", aX);
  body->SetInt("y", aY);
  body->SetInt("width", aW);
  body->SetInt("height", aH);
  SendUI(Id(), "imeRange", body);
}

// --- Printing and saving

namespace {

void SendSaved(CefRefPtr<HostUI> aUI, uint32_t aViewId, int aSaveId,
               bool aOk) {
  UIDict body = CefDictionaryValue::Create();
  body->SetInt("saveId", aSaveId);
  body->SetBool("ok", aOk);
  SendUI(aViewId, "pageSaved", body);
}

class PdfSaved final : public CefPdfPrintCallback {
 public:
  explicit PdfSaved(std::function<void(bool)> aDone)
      : mDone(std::move(aDone)) {}
  void OnPdfPrintFinished(const CefString&, bool aOk) override { mDone(aOk); }

 private:
  std::function<void(bool)> mDone;
  IMPLEMENT_REFCOUNTING(PdfSaved);
};

class SourceSaver final : public CefStringVisitor {
 public:
  SourceSaver(const std::string& aPath, std::function<void(bool)> aDone)
      : mPath(aPath), mDone(std::move(aDone)) {}
  void Visit(const CefString& aText) override {
    bool ok = false;
    if (FILE* f = fopen(mPath.c_str(), "wbe")) {
      // The mark wins over the charset the page declares.
      std::string text = "\xEF\xBB\xBF" + aText.ToString();
      ok = fwrite(text.data(), 1, text.size(), f) == text.size();
      ok = fclose(f) == 0 && ok;
    }
    mDone(ok);
  }

 private:
  std::string mPath;
  std::function<void(bool)> mDone;
  IMPLEMENT_REFCOUNTING(SourceSaver);
};

// The whole page as a PNG, also what is scrolled out of view. DevTools' own
// "beyond the viewport" repeats the visible part when Chromium renders off
// screen, so the view is as high as the page for a moment. Gecko gets no frame
// of that.
class PageShot final : public CefDevToolsMessageObserver {
 public:
  PageShot(CefRefPtr<HostView> aView, const std::string& aPath,
           std::function<void(bool)> aDone)
      : mView(aView),
        mBrowser(aView->Browser()),
        mPath(aPath),
        mDone(std::move(aDone)) {}

  void Start() {
    mObserver = mBrowser->GetHost()->AddDevToolsMessageObserver(this);
    Measure();
  }

  void OnDevToolsMethodResult(CefRefPtr<CefBrowser>, int aId, bool aSuccess,
                              const void* aResult, size_t aSize) override {
    if (aId != mCall || mStep == Step::kDone) return;
    CefRefPtr<CefValue> value =
        aSuccess ? CefParseJSON(aResult, aSize, JSON_PARSER_RFC) : nullptr;
    UIDict result = value && value->GetType() == VTYPE_DICTIONARY
                        ? value->GetDictionary()
                        : nullptr;
    if (!result) {
      Log(1, "screenshot: %s",
          std::string(static_cast<const char*>(aResult), aSize)
              .substr(0, 300)
              .c_str());
      if (mStep == Step::kShrink) {
        Finish();
      } else {
        Shrink();
      }
      return;
    }
    switch (mStep) {
      case Step::kMeasure: {
        UIDict shown = result->GetDictionary("cssLayoutViewport");
        mShownHeight = Number(shown, "clientHeight");
        mX = Number(shown, "pageX");
        mY = Number(shown, "pageY");
        double height =
            std::min(Number(result->GetDictionary("cssContentSize"), "height"),
                     kMaxPixels / mView->Scale());
        if (height <= mShownHeight) {
          Capture();
          return;
        }
        mStep = Step::kGrow;
        mHeight = int(height);
        mView->SetCaptureHeight(mHeight);
        Later();
        break;
      }
      case Step::kGrow:
        // The page is laid out anew in its own process.
        if (Number(result->GetDictionary("cssLayoutViewport"),
                   "clientHeight") >= mHeight - 1) {
          Capture();
        } else {
          Retry();
        }
        break;
      case Step::kCapture:
        mOk = Write(result->GetString("data"));
        Shrink();
        break;
      case Step::kShrink:
        if (Number(result->GetDictionary("cssLayoutViewport"),
                   "clientHeight") <= mShownHeight + 1) {
          mBrowser->GetMainFrame()->ExecuteJavaScript(
              "scrollTo({left:" + std::to_string(mX) +
                  ",top:" + std::to_string(mY) + ",behavior:'instant'})",
              "", 0);
          Finish();
        } else {
          Retry();
        }
        break;
      case Step::kDone:
        break;
    }
  }

  void OnDevToolsAgentDetached(CefRefPtr<CefBrowser>) override { Finish(); }

 private:
  enum class Step { kMeasure, kGrow, kCapture, kShrink, kDone };
  // A picture can't be larger than a texture.
  static constexpr double kMaxPixels = 16384;
  static constexpr int kRetryMs = 50;
  static constexpr int kRetries = 60;

  // A whole number comes as an integer.
  static double Number(UIDict aDict, const char* aKey) {
    if (!aDict) return 0;
    return aDict->GetType(aKey) == VTYPE_INT ? double(aDict->GetInt(aKey))
                                             : aDict->GetDouble(aKey);
  }

  void Run(const char* aMethod, UIDict aParams) {
    mCall = mBrowser->GetHost()->ExecuteDevToolsMethod(0, aMethod, aParams);
    if (!mCall) Finish();
  }
  void Measure() {
    if (mStep != Step::kDone) Run("Page.getLayoutMetrics", nullptr);
  }
  void Later() {
    CefPostDelayedTask(TID_UI, base::BindOnce(&PageShot::Measure, this),
                       kRetryMs);
  }
  void Retry() {
    if (++mTries < kRetries) {
      Later();
    } else if (mStep == Step::kShrink) {
      Finish();
    } else {
      Shrink();
    }
  }

  void Capture() {
    mStep = Step::kCapture;
    UIDict params = CefDictionaryValue::Create();
    params->SetString("format", "png");
    Run("Page.captureScreenshot", params);
  }

  void Shrink() {
    if (!mHeight) {
      Finish();
      return;
    }
    mStep = Step::kShrink;
    mTries = 0;
    mView->SetCaptureHeight(0);
    Later();
  }

  bool Write(const CefString& aBase64) {
    CefRefPtr<CefBinaryValue> png = CefBase64Decode(aBase64);
    if (!png || !png->GetSize()) return false;
    std::vector<char> bytes(png->GetSize());
    png->GetData(bytes.data(), bytes.size(), 0);
    FILE* f = fopen(mPath.c_str(), "wbe");
    if (!f) return false;
    bool ok = fwrite(bytes.data(), 1, bytes.size(), f) == bytes.size();
    return fclose(f) == 0 && ok;
  }

  void Finish() {
    if (mStep == Step::kDone) return;
    mStep = Step::kDone;
    mView->EndCapture();
    mDone(mOk);
    // Not from within its own call.
    CefPostTask(TID_UI, base::BindOnce(&PageShot::Leave, this));
  }
  void Leave() { mObserver = nullptr; }

  CefRefPtr<HostView> mView;
  CefRefPtr<CefBrowser> mBrowser;
  std::string mPath;
  std::function<void(bool)> mDone;
  CefRefPtr<CefRegistration> mObserver;
  Step mStep = Step::kMeasure;
  int mCall = 0;
  int mTries = 0;
  int mHeight = 0;
  double mShownHeight = 0;
  double mX = 0, mY = 0;
  bool mOk = false;
  IMPLEMENT_REFCOUNTING(PageShot);
};

}  // namespace

void HostUI::OnPrintSettings(CefRefPtr<CefBrowser>,
                             CefRefPtr<CefPrintSettings> aSettings, bool) {
  // Without a paper Chromium gives up before it calls OnPrintDialog. This one
  // (A4) is never used: Gecko prints.
  aSettings->SetDPI(300);
  aSettings->SetPrinterPrintableArea(CefSize(2480, 3508),
                                     CefRect(0, 0, 2480, 3508), false);
}

bool HostUI::OnPrintDialog(CefRefPtr<CefBrowser>, bool,
                           CefRefPtr<CefPrintDialogCallback>) {
  // Gecko asks for a PDF once Chromium has given up on this one.
  if (CanAsk()) SendUI(Id(), "printRequest");
  return false;
}

void HostUI::SavePage(UIDict aMsg) {
  CefRefPtr<HostUI> self = this;
  auto done = [self, view = Id(), id = aMsg->GetInt("saveId")](bool aOk) {
    SendSaved(self, view, id, aOk);
  };
  CefRefPtr<CefBrowser> browser = mView ? mView->Browser() : nullptr;
  std::string path = aMsg->GetString("path").ToString();
  if (!browser || path.empty()) {
    done(false);
    return;
  }
  if (aMsg->GetString("format") == "html") {
    browser->GetMainFrame()->GetSource(new SourceSaver(path, done));
    return;
  }
  if (aMsg->GetString("format") == "png") {
    if (mView->Capturing()) {
      done(false);
      return;
    }
    CefRefPtr<PageShot> shot = new PageShot(mView, path, done);
    shot->Start();
    return;
  }
  CefPdfPrintSettings settings;
  settings.print_background = aMsg->GetBool("background");
  settings.prefer_css_page_size = true;
  settings.generate_tagged_pdf = true;
  settings.generate_document_outline = true;
  if (aMsg->GetDouble("paperWidth") > 0 && aMsg->GetDouble("paperHeight") > 0) {
    settings.paper_width = aMsg->GetDouble("paperWidth");
    settings.paper_height = aMsg->GetDouble("paperHeight");
  }
  browser->GetHost()->PrintToPDF(path, settings, new PdfSaved(done));
}

// --- Downloads

bool HostUI::OnBeforeDownload(CefRefPtr<CefBrowser> aBrowser,
                              CefRefPtr<CefDownloadItem> aItem,
                              const CefString& aName,
                              CefRefPtr<CefBeforeDownloadCallback> aCallback) {
  return mView && AskDownload(aBrowser, mView->DownloadsFrom(), aItem, aName,
                              aCallback);
}

void HostUI::OnDownloadUpdated(CefRefPtr<CefBrowser> aBrowser,
                               CefRefPtr<CefDownloadItem> aItem,
                               CefRefPtr<CefDownloadItemCallback> aCallback) {
  UpdateDownload(aBrowser, aItem, aCallback);
}

}  // namespace dhyana
