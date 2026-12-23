/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "HostDrag.h"

#include "HostCommon.h"
#include "HostView.h"
#include "include/cef_parser.h"
#include "include/cef_stream.h"

namespace dhanya {

namespace {

// The drag a page of ours started, until dragEnd. Dropping it on one of our
// pages passes the same data on, with the types only pages understand.
int gDragId = 0;
CefRefPtr<CefDragData> gDragData;

constexpr size_t kMaxText = 4 * 1024 * 1024;

CefMouseEvent MouseAt(UIDict aMsg) {
  CefMouseEvent e;
  e.x = int(aMsg->GetDouble("x"));
  e.y = int(aMsg->GetDouble("y"));
  e.modifiers = EVENTFLAG_LEFT_MOUSE_BUTTON;
  if (aMsg->GetBool("shift")) e.modifiers |= EVENTFLAG_SHIFT_DOWN;
  if (aMsg->GetBool("ctrl")) e.modifiers |= EVENTFLAG_CONTROL_DOWN;
  if (aMsg->GetBool("alt")) e.modifiers |= EVENTFLAG_ALT_DOWN;
  return e;
}

CefRenderHandler::DragOperationsMask Ops(UIDict aMsg, const char* aKey) {
  return CefRenderHandler::DragOperationsMask(aMsg->GetInt(aKey));
}

CefRefPtr<CefDragData> DataFrom(UIDict aMsg) {
  if (gDragData && aMsg->GetInt("dragId") == gDragId) {
    CefRefPtr<CefDragData> data = gDragData->Clone();
    data->ResetFileContents();  // CEF refuses data that still has them
    return data;
  }
  CefRefPtr<CefDragData> data = CefDragData::Create();
  if (aMsg->HasKey("text")) data->SetFragmentText(aMsg->GetString("text"));
  if (aMsg->HasKey("html")) data->SetFragmentHtml(aMsg->GetString("html"));
  if (aMsg->HasKey("url")) {
    data->SetLinkURL(aMsg->GetString("url"));
    data->SetLinkTitle(aMsg->GetString("title"));
  }
  if (CefRefPtr<CefListValue> files = aMsg->GetList("files")) {
    for (size_t i = 0; i < files->GetSize(); ++i) {
      std::string path = files->GetString(i).ToString();
      data->AddFile(path, path.substr(path.rfind('/') + 1));
    }
  }
  return data;
}

}  // namespace

bool StartDrag(HostView* aView, CefRefPtr<CefDragData> aData, uint32_t aOps) {
  UIDict body = CefDictionaryValue::Create();
  auto text = [&](const char* aKey, const CefString& aText) {
    if (!aText.empty() && aText.length() < kMaxText) {
      body->SetString(aKey, aText);
    }
  };
  text("text", aData->GetFragmentText());
  text("html", aData->GetFragmentHtml());
  text("url", aData->GetLinkURL());
  text("title", aData->GetLinkTitle());
  // An image: Gecko says where to write it (dragFile).
  if (aData->GetFileContents(nullptr) > 0) {
    text("fileName", aData->GetFileName());
  }
  if (aData->HasImage()) {
    int w = 0, h = 0;
    CefRefPtr<CefBinaryValue> png = aData->GetImage()->GetAsPNG(1, true, w, h);
    if (png && png->GetSize() && png->GetSize() < kMaxText) {
      std::string bytes(png->GetSize(), 0);
      png->GetData(bytes.data(), bytes.size(), 0);
      body->SetString("image", CefBase64Encode(bytes.data(), bytes.size()));
      CefPoint at = aData->GetImageHotspot();
      body->SetInt("imageX", at.x);
      body->SetInt("imageY", at.y);
    }
  }
  body->SetInt("ops", int(aOps));
  body->SetInt("dragId", ++gDragId);
  gDragData = aData;
  if (aView->Live() && SendUI(aView->Id(), "dragStart", body)) return true;
  gDragData = nullptr;
  return false;
}

bool DragCommand(HostView* aView, const std::string& aType, UIDict aMsg) {
  if (aType != "drop" && aType.rfind("drag", 0) != 0) return false;
  CefRefPtr<CefBrowser> browser = aView ? aView->Browser() : nullptr;
  if (!browser) return true;
  CefRefPtr<CefBrowserHost> host = browser->GetHost();
  if (aType == "dragEnter") {
    host->DragTargetDragEnter(DataFrom(aMsg), MouseAt(aMsg), Ops(aMsg, "ops"));
    host->DragTargetDragOver(MouseAt(aMsg), Ops(aMsg, "ops"));
  } else if (aType == "dragOver") {
    host->DragTargetDragOver(MouseAt(aMsg), Ops(aMsg, "ops"));
  } else if (aType == "dragLeave") {
    host->DragTargetDragLeave();
  } else if (aType == "drop") {
    host->DragTargetDrop(MouseAt(aMsg));
  } else if (aType == "dragFile") {
    if (gDragData && aMsg->GetInt("dragId") == gDragId) {
      CefRefPtr<CefStreamWriter> file =
          CefStreamWriter::CreateForFile(aMsg->GetString("path"));
      if (file) gDragData->GetFileContents(file);
    }
  } else if (aType == "dragEnd") {
    CefMouseEvent at = MouseAt(aMsg);
    host->DragSourceEndedAt(at.x, at.y, Ops(aMsg, "op"));
    host->DragSourceSystemDragEnded();
    if (aMsg->GetInt("dragId") == gDragId) gDragData = nullptr;
  } else {
    return false;
  }
  return true;
}

}  // namespace dhanya
