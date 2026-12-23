/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "HostAutofill.h"

#include <vector>

#include "HostCommon.h"
#include "HostView.h"
#include "include/cef_browser.h"

// Names and arguments of the process messages, shared with the helper.
#include "../helper/AutofillMessages.h"

namespace dhyana {

#ifndef CEF_HAS_FRAME_ISOLATED_WORLD

// Stock CEF: no isolated world to run the script in, and no way to learn a
// frame's real origin. The feature stays off.
uint32_t AutofillCapability() { return 0; }
bool HandleAutofillMessage(HostView&, CefRefPtr<CefFrame>, CefProcessId,
                           CefRefPtr<CefProcessMessage>) {
  return false;
}
void SendAutofillCommand(HostView&, const std::string&, const std::string&,
                         const std::string&, const std::string&) {}
void RescanAutofill(HostView&) {}

#else

namespace {

bool HasValues(uint32_t aKind) {
  return aKind == DHYANA_AUTOFILL_SUBMIT || aKind == DHYANA_AUTOFILL_EDITED;
}

// Never logs what a message holds, only that it was dropped.
void Dropped(const HostView& aView, const char* aWhy) {
  Log(1, "view %u: autofill message dropped: %s", aView.Id(), aWhy);
}

}  // namespace

uint32_t AutofillCapability() { return DHYANA_CAP_AUTOFILL; }

bool HandleAutofillMessage(HostView& aView, CefRefPtr<CefFrame> aFrame,
                           CefProcessId aSource,
                           CefRefPtr<CefProcessMessage> aMessage) {
  if (aMessage->GetName() != kAutofillEventMessage) return false;
  if (aSource != PID_RENDERER || !aFrame || !aFrame->IsValid()) return true;
  if (!aView.Id()) return true;  // not adopted yet: see RescanAutofill

  CefRefPtr<CefListValue> args = aMessage->GetArgumentList();
  if (!args || args->GetSize() != kAutofillEventArgs) {
    Dropped(aView, "malformed");
    return true;
  }
  const int kind = args->GetInt(0);
  if (kind < DHYANA_AUTOFILL_FORMS || kind > DHYANA_AUTOFILL_EDITED) {
    Dropped(aView, "unknown kind");
    return true;
  }
  if (HasValues(kind) && aView.IsPrivate()) {
    Dropped(aView, "values from a private page");
    return true;
  }

  // The browser process's own origin decides. What the renderer says about
  // itself only shows that this message is from the document before a
  // navigation.
  const std::string origin = aFrame->GetSecurityOrigin();
  if (origin.empty() || origin == "null" ||
      origin != args->GetString(2).ToString()) {
    Dropped(aView, "opaque or stale origin");
    return true;
  }
  std::string ancestors;
  size_t depth = 0;
  for (CefRefPtr<CefFrame> f = aFrame->GetParent(); f; f = f->GetParent()) {
    const std::string o = f->GetSecurityOrigin();
    if (o.empty() || ++depth > DHYANA_AUTOFILL_MAX_ANCESTORS) {
      Dropped(aView, "detached or too deep");
      return true;
    }
    if (!ancestors.empty()) ancestors += '\n';
    ancestors += o;
  }
  if (depth == 0 && !aFrame->IsMain()) {
    Dropped(aView, "no parent");
    return true;
  }

  const std::string frameId = aFrame->GetIdentifier();
  const std::string documentId = args->GetString(1);
  const std::string json = args->GetString(7);
  if (frameId.size() > DHYANA_AUTOFILL_MAX_ID ||
      documentId.size() > DHYANA_AUTOFILL_MAX_ID ||
      origin.size() > DHYANA_AUTOFILL_MAX_ORIGIN ||
      ancestors.size() >
          DHYANA_AUTOFILL_MAX_ORIGIN * size_t(8) ||
      json.size() > DHYANA_AUTOFILL_MAX_JSON) {
    Dropped(aView, "too long");
    return true;
  }

  DhyanaAutofillEvent event{};
  event.kind = uint32_t(kind);
  if (kind == DHYANA_AUTOFILL_FOCUS || kind == DHYANA_AUTOFILL_INPUT) {
    const CefRect rect = aFrame->ConvertRectToRootView(
        CefRect(args->GetInt(3), args->GetInt(4), args->GetInt(5),
                args->GetInt(6)));
    event.x = rect.x;
    event.y = rect.y;
    event.width = rect.width;
    event.height = rect.height;
  }
  Msg(DHYANA_MSG_AUTOFILL_EVENT, aView.Id())
      .Struct(event)
      .Str(frameId)
      .Str(documentId)
      .Str(origin)
      .Str(ancestors)
      .Str(json)
      .Send();
  return true;
}

void SendAutofillCommand(HostView& aView, const std::string& aFrameId,
                         const std::string& aDocumentId,
                         const std::string& aOrigin, const std::string& aJson) {
  if (!aView.HasBrowser()) return;
  CefRefPtr<CefFrame> frame = aView.Browser()->GetFrameByIdentifier(aFrameId);
  if (!frame || !frame->IsValid()) {
    Dropped(aView, "the frame is gone");
    return;
  }
  // The command can hold a password: only for the origin Gecko matched it to.
  if (aOrigin.empty() || aOrigin == "null" ||
      frame->GetSecurityOrigin().ToString() != aOrigin) {
    Dropped(aView, "the frame has another origin now");
    return;
  }
  CefRefPtr<CefProcessMessage> message =
      CefProcessMessage::Create(kAutofillCommandMessage);
  CefRefPtr<CefListValue> args = message->GetArgumentList();
  args->SetString(0, aDocumentId);
  args->SetString(1, aOrigin);
  args->SetString(2, aJson);
  frame->SendProcessMessage(PID_RENDERER, message);
}

void RescanAutofill(HostView& aView) {
  if (!aView.HasBrowser()) return;
  std::vector<CefString> ids;
  aView.Browser()->GetFrameIdentifiers(ids);
  for (const CefString& id : ids) {
    CefRefPtr<CefFrame> frame = aView.Browser()->GetFrameByIdentifier(id);
    if (frame && frame->IsValid()) {
      frame->SendProcessMessage(PID_RENDERER,
                                CefProcessMessage::Create(kAutofillRescanMessage));
    }
  }
}

#endif  // CEF_HAS_FRAME_ISOLATED_WORLD

}  // namespace dhyana
