/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Vim navigation: relays between Gecko and the script that dhyana-cef-helper
// runs in the page's frames (../helper/NavigationRenderer.cpp). See
// ../HOST_PROTOCOL.md, `navigate`.

#include <algorithm>

#include "../helper/NavigationMessages.h"
#include "HostCommon.h"
#include "HostUI.h"
#include "HostView.h"

namespace dhyana {

namespace {

constexpr size_t kMaxNavigations = 16;
// Of what a page's process may say about its hints.
constexpr size_t kMaxAnswer = 256;
// Of a link that the user copies.
constexpr size_t kMaxAddress = 65536;

void SendCommand(CefRefPtr<CefFrame> aFrame, int aId, const CefString& aJson) {
  if (!aFrame || !aFrame->IsValid()) return;
  CefRefPtr<CefProcessMessage> message =
      CefProcessMessage::Create(kNavigationCommandMessage);
  CefRefPtr<CefListValue> args = message->GetArgumentList();
  args->SetInt(0, aId);
  args->SetString(1, aJson);
  aFrame->SendProcessMessage(PID_RENDERER, message);
}

}  // namespace

void HostUI::Navigate(const CefString& aJson, bool aEverywhere,
                      const CefString& aFrame, bool aTell) {
  CefRefPtr<CefBrowser> browser = mView ? mView->Browser() : nullptr;
  if (!browser) return;
  if (!aFrame.empty()) {
    SendCommand(browser->GetFrameByIdentifier(aFrame), 0, aJson);
    return;
  }
  if (aEverywhere) {
    std::vector<CefString> ids;
    browser->GetFrameIdentifiers(ids);
    // The page itself first: its hints get the shortest labels.
    const std::string main =
        browser->GetMainFrame()->GetIdentifier().ToString();
    std::stable_partition(ids.begin(), ids.end(), [&](const CefString& id) {
      return id.ToString() == main;
    });
    if (aTell && CanAsk()) {
      CefRefPtr<CefListValue> frames = CefListValue::Create();
      for (const CefString& id : ids) frames->SetString(frames->GetSize(), id);
      UIDict body = CefDictionaryValue::Create();
      body->SetString("kind", "frames");
      body->SetList("frames", frames);
      SendUI(Id(), "navigateAnswer", body);
    }
    for (const CefString& id : ids) {
      SendCommand(browser->GetFrameByIdentifier(id), 0, aJson);
    }
    return;
  }
  // Kept here: a page's process doesn't get to say what the next frame does.
  static int sNextId = 0;
  mNavigations.emplace_back(++sNextId, aJson);
  if (mNavigations.size() > kMaxNavigations) mNavigations.pop_front();
  CefRefPtr<CefFrame> frame = browser->GetFocusedFrame();
  SendCommand(frame ? frame : browser->GetMainFrame(), sNextId, aJson);
}

bool HostUI::NavigationMessage(CefRefPtr<CefFrame> aFrame, CefProcessId aSource,
                               CefRefPtr<CefProcessMessage> aMessage) {
  const CefString name = aMessage->GetName();
  const bool field = name == kNavigationFieldMessage;
  const bool answer = name == kNavigationAnswerMessage;
  if (!field && !answer && name != kNavigationRefusedMessage) return false;
  if (aSource != PID_RENDERER || !aFrame || !aFrame->IsValid()) return true;
  if (field) {
    if (CanAsk()) SendUI(Id(), "navigateField");
    return true;
  }
  if (answer) {
    CefRefPtr<CefListValue> args = aMessage->GetArgumentList();
    const CefString kind = args->GetString(0), data = args->GetString(1);
    const size_t max = kind == "address" ? kMaxAddress : kMaxAnswer;
    if (!CanAsk() || kind.length() > kMaxAnswer || data.length() > max ||
        kind == "frames") {
      return true;
    }
    UIDict body = CefDictionaryValue::Create();
    body->SetString("kind", kind);
    body->SetString("data", data);
    body->SetString("frame", aFrame->GetIdentifier());
    if (kind == "click") {
      const CefRect point = aFrame->ConvertRectToRootView(
          CefRect(args->GetInt(2), args->GetInt(3), 1, 1));
      body->SetInt("x", point.x);
      body->SetInt("y", point.y);
    }
    SendUI(Id(), "navigateAnswer", body);
    return true;
  }
  const int id = aMessage->GetArgumentList()->GetInt(0);
  for (const auto& [sent, json] : mNavigations) {
    if (sent == id) {
      SendCommand(aFrame->GetParent(), id, json);
      break;
    }
  }
  return true;
}

}  // namespace dhyana
