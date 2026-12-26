/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "HostNotifications.h"

#include <map>
#include <vector>

#include "HostCommon.h"
#include "HostView.h"
#include "include/cef_parser.h"

namespace dhyana {

#ifdef CEF_HAS_NOTIFICATION_HANDLER

namespace {

// Shown by Gecko and not closed, by our own number.
HOST_GLOBAL std::map<int, CefRefPtr<CefNotification>> gShown;
int gNextKey = 0;

// Desktops show icons at 32 to 96 px.
constexpr int kMaxIcon = 512;

CefString IconUrl(CefRefPtr<CefImage> aIcon) {
  if (!aIcon || aIcon->IsEmpty() || int(aIcon->GetWidth()) > kMaxIcon ||
      int(aIcon->GetHeight()) > kMaxIcon) {
    return CefString();
  }
  int w = 0, h = 0;
  CefRefPtr<CefBinaryValue> png = aIcon->GetAsPNG(1.0f, true, w, h);
  if (!png) return CefString();
  return "data:image/png;base64," +
         CefBase64Encode(png->GetRawData(), png->GetSize()).ToString();
}

class NotificationHandler final : public CefNotificationHandler {
 public:
  void OnShowNotification(CefRefPtr<CefNotification> aShown) override {
    uint32_t contextId = 0;
    bool isPrivate = false;
    if (!FindContext(aShown->GetRequestContext(), contextId, isPrivate)) {
      Log(0, "notification from an unknown context");
      aShown->Close(false);
      return;
    }
    int key = ++gNextKey;
    UIDict body = CefDictionaryValue::Create();
    body->SetInt("key", key);
    // Gecko replaces a shown one with the same name.
    body->SetString("name", std::to_string(contextId) + ":" +
                                aShown->GetID().ToString());
    body->SetInt("userContextId", int(contextId));
    body->SetBool("isPrivate", isPrivate);
    body->SetString("origin", aShown->GetOrigin());
    body->SetString("pageUrl", aShown->GetDocumentURL());
    body->SetString("title", aShown->GetTitle());
    body->SetString("text", aShown->GetBody());
    body->SetString("icon", IconUrl(aShown->GetIcon()));
    body->SetBool("silent", aShown->IsSilent());
    body->SetBool("requireInteraction", aShown->RequiresInteraction());
    std::vector<CefString> titles;
    aShown->GetActions(titles);
    CefRefPtr<CefListValue> actions = CefListValue::Create();
    for (size_t i = 0; i < titles.size(); ++i) actions->SetString(i, titles[i]);
    body->SetList("actions", actions);
    for (auto it = gShown.begin(); it != gShown.end();) {
      it = it->second->IsValid() ? std::next(it) : gShown.erase(it);
    }
    if (!SendUI(0, "notificationShow", body)) {
      aShown->Close(false);
      return;
    }
    gShown[key] = aShown;
  }

  void OnCloseNotification(CefRefPtr<CefNotification> aShown) override {
    for (auto it = gShown.begin(); it != gShown.end(); ++it) {
      if (it->second->GetID() != aShown->GetID() ||
          !it->second->GetRequestContext()->IsSame(
              aShown->GetRequestContext())) {
        continue;
      }
      UIDict body = CefDictionaryValue::Create();
      body->SetInt("key", it->first);
      gShown.erase(it);
      SendUI(0, "notificationHide", body);
      return;
    }
  }

  IMPLEMENT_REFCOUNTING(NotificationHandler);
};

}  // namespace

CefRefPtr<CefNotificationHandler> CreateNotificationHandler() {
  return new NotificationHandler();
}

bool NotificationCommand(const std::string& aType, UIDict aMsg) {
  if (aType != "notificationClick" && aType != "notificationClosed") {
    return false;
  }
  auto it = gShown.find(aMsg->GetInt("key"));
  if (it == gShown.end()) return true;
  CefRefPtr<CefNotification> shown = it->second;
  if (aType == "notificationClick") {
    shown->Click(aMsg->HasKey("action") ? aMsg->GetInt("action") : -1);
  } else {
    gShown.erase(it);
    shown->Close(aMsg->GetBool("byUser"));
  }
  return true;
}

#else

bool NotificationCommand(const std::string&, UIDict) { return false; }

#endif

}  // namespace dhyana
