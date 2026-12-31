/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "HostStandIns.h"

#include <string.h>

#include <algorithm>
#include <utility>

#include "../helper/StandInMessages.h"
#include "HostCommon.h"
#include "HostUI.h"
#include "HostView.h"
#include "include/cef_parser.h"

namespace dhyana {

namespace {

constexpr size_t kMaxJson = 4096;

class Answer final : public CefResourceHandler {
 public:
  Answer(StandInPtr aStandIn, std::string aOrigin)
      : mStandIn(std::move(aStandIn)), mOrigin(std::move(aOrigin)) {
    if (mStandIn->isBase64) mDecoded = CefBase64Decode(mStandIn->body);
  }

  bool Open(CefRefPtr<CefRequest>, bool& aHandleRequest,
            CefRefPtr<CefCallback>) override {
    aHandleRequest = true;
    return true;
  }

  void GetResponseHeaders(CefRefPtr<CefResponse> aResponse, int64_t& aLength,
                          CefString&) override {
    aLength = int64_t(Size());
    aResponse->SetStatus(200);
    aResponse->SetStatusText("OK");
    aResponse->SetMimeType(mStandIn->mimeType);
    aResponse->SetCharset("utf-8");
    // As with Firefox's stand-ins, any page may use them in any way.
    aResponse->SetHeaderByName("Cache-Control", "no-store", true);
    aResponse->SetHeaderByName("Cross-Origin-Resource-Policy", "cross-origin",
                               true);
    aResponse->SetHeaderByName("Access-Control-Allow-Origin",
                               mOrigin.empty() ? "*" : mOrigin, true);
    if (!mOrigin.empty()) {
      aResponse->SetHeaderByName("Access-Control-Allow-Credentials", "true",
                                 true);
    }
  }

  bool Read(void* aOut, int aBytes, int& aRead,
            CefRefPtr<CefResourceReadCallback>) override {
    size_t n = std::min(Size() - mPos, size_t(std::max(aBytes, 0)));
    memcpy(aOut, Data() + mPos, n);
    mPos += n;
    aRead = int(n);
    return n > 0;
  }

  void Cancel() override {}

 private:
  size_t Size() const {
    if (!mStandIn->isBase64) return mStandIn->body.size();
    return mDecoded ? mDecoded->GetSize() : 0;
  }
  const char* Data() const {
    return mStandIn->isBase64 ? static_cast<const char*>(
                                    mDecoded ? mDecoded->GetRawData() : nullptr)
                              : mStandIn->body.data();
  }

  const StandInPtr mStandIn;
  const std::string mOrigin;
  CefRefPtr<CefBinaryValue> mDecoded;
  size_t mPos = 0;
  IMPLEMENT_REFCOUNTING(Answer);
};

void SendTo(CefRefPtr<CefFrame> aFrame, const char* aName,
            const std::string& aText) {
  CefRefPtr<CefProcessMessage> message = CefProcessMessage::Create(aName);
  message->GetArgumentList()->SetString(0, aText);
  aFrame->SendProcessMessage(PID_RENDERER, message);
}

}  // namespace

CefRefPtr<CefResourceHandler> AnswerWith(StandInPtr aStandIn,
                                         CefRefPtr<CefRequest> aRequest) {
  return new Answer(std::move(aStandIn),
                    aRequest->GetHeaderByName("Origin").ToString());
}

void RunStandInScript(CefRefPtr<CefFrame> aFrame, bool aIsFrameLoad,
                      const StandIn& aStandIn) {
  if (aStandIn.script.empty() || !aFrame || !aFrame->IsValid()) return;
  CefRefPtr<CefFrame> frame = aFrame;
  if (aIsFrameLoad || !frame->IsMain()) frame = frame->GetParent();
  if (frame && frame->IsValid()) {
    SendTo(frame, kStandInRunMessage, aStandIn.script);
  }
}

void SendToStandIn(HostView& aView, const std::string& aFrameId,
                   const std::string& aJson) {
  if (!aView.HasBrowser()) return;
  CefRefPtr<CefFrame> frame = aView.Browser()->GetFrameByIdentifier(aFrameId);
  if (frame && frame->IsValid()) SendTo(frame, kStandInMessage, aJson);
}

bool HandleStandInMessage(HostView& aView, CefRefPtr<CefFrame> aFrame,
                          CefProcessId aSource,
                          CefRefPtr<CefProcessMessage> aMessage) {
  if (aMessage->GetName() != kStandInMessage) return false;
  if (aSource != PID_RENDERER || !aFrame || !aFrame->IsValid()) return true;
  std::string json = aMessage->GetArgumentList()->GetString(0);
  if (json.size() > kMaxJson) return true;
  UIDict body = CefDictionaryValue::Create();
  body->SetString("frame", aFrame->GetIdentifier());
  body->SetString("json", json);
  SendUI(aView.Id(), "standIn", body);
  return true;
}

}  // namespace dhyana
