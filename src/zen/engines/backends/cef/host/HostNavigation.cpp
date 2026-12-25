/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Vim navigation: relays between Gecko and the script that dhyana-cef-helper
// runs in the page's frames (../helper/NavigationRenderer.cpp). See
// ../HOST_PROTOCOL.md, `navigate`.

#include "../helper/NavigationMessages.h"
#include "HostCommon.h"
#include "HostUI.h"
#include "HostView.h"

namespace dhyana {

namespace {

constexpr size_t kMaxNavigations = 16;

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

void HostUI::Navigate(const CefString& aJson, bool aEverywhere) {
  CefRefPtr<CefBrowser> browser = mView ? mView->Browser() : nullptr;
  if (!browser) return;
  if (aEverywhere) {
    std::vector<CefString> ids;
    browser->GetFrameIdentifiers(ids);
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
  if (!field && name != kNavigationRefusedMessage) return false;
  if (aSource != PID_RENDERER || !aFrame || !aFrame->IsValid()) return true;
  if (field) {
    if (CanAsk()) SendUI(Id(), "navigateField");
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
