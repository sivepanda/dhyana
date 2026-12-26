/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "HostDownloads.h"

#include <list>
#include <map>

#include "HostCommon.h"
#include "HostView.h"

namespace dhyana {

namespace {

struct Download {
  int browserId = 0;
  uint32_t itemId = 0;  // unique per request context, so per browser
  CefRefPtr<CefBeforeDownloadCallback> before;  // until Gecko answers
  CefRefPtr<CefDownloadItemCallback> control;
  bool interrupted = false;
  bool cancelWanted = false;
};
HOST_GLOBAL std::map<int, Download> gDownloads;

struct Started {
  int browserId;
  std::string url;
  int token;
};
HOST_GLOBAL std::list<Started> gStarted;

void SendState(int aId, const char* aState, UIDict aBody = nullptr) {
  UIDict body = aBody ? aBody : CefDictionaryValue::Create();
  body->SetInt("downloadId", aId);
  body->SetString("state", aState);
  SendUI(0, "downloadState", body);
}

}  // namespace

bool AskDownload(CefRefPtr<CefBrowser> aBrowser, const DownloadOrigin& aFrom,
                 CefRefPtr<CefDownloadItem> aItem, const CefString& aName,
                 CefRefPtr<CefBeforeDownloadCallback> aCallback) {
  static int sNextId = 0;
  int id = ++sNextId;
  UIDict body = CefDictionaryValue::Create();
  body->SetInt("downloadId", id);
  body->SetInt("userContextId", int(aFrom.contextId));
  body->SetBool("isPrivate", aFrom.isPrivate);
  body->SetBool("blank", aFrom.blank);
  body->SetString("pageUrl", aFrom.pageUrl);
  body->SetString("url", aItem->GetURL());
  body->SetString("name", aName);
  body->SetString("mimeType", aItem->GetMimeType());
  body->SetDouble("total", double(aItem->GetTotalBytes()));
  std::string original = aItem->GetOriginalUrl().ToString();
  for (auto it = gStarted.begin(); it != gStarted.end(); ++it) {
    if (it->browserId == aBrowser->GetIdentifier() && it->url == original) {
      body->SetInt("token", it->token);
      gStarted.erase(it);
      break;
    }
  }
  // To the view while it is there, so that Gecko knows the tab.
  if (!SendUI(aFrom.viewId, "downloadStart", body)) return false;
  Download& d = gDownloads[id];
  d.browserId = aBrowser->GetIdentifier();
  d.itemId = aItem->GetId();
  d.before = aCallback;
  return true;
}

void UpdateDownload(CefRefPtr<CefBrowser> aBrowser,
                    CefRefPtr<CefDownloadItem> aItem,
                    CefRefPtr<CefDownloadItemCallback> aCallback) {
  int browserId = aBrowser->GetIdentifier();
  auto it = gDownloads.begin();
  while (it != gDownloads.end() && (it->second.browserId != browserId ||
                                    it->second.itemId != aItem->GetId())) {
    ++it;
  }
  if (it == gDownloads.end()) return;  // not asked about yet
  int id = it->first;
  Download& d = it->second;
  d.control = aCallback;
  UIDict body = CefDictionaryValue::Create();
  body->SetDouble("received", double(aItem->GetReceivedBytes()));
  body->SetDouble("total", double(aItem->GetTotalBytes()));
  if (aItem->IsComplete() || aItem->IsCanceled()) {
    bool complete = aItem->IsComplete();
    gDownloads.erase(it);
    SendState(id, complete ? "complete" : "canceled", body);
  } else if (d.cancelWanted) {
    d.cancelWanted = false;
    aCallback->Cancel();
    return;
  } else if (d.before) {
    return;  // Gecko doesn't show it before it has chosen a file
  } else if (aItem->IsInterrupted()) {
    d.interrupted = true;
    int reason = int(aItem->GetInterruptReason());
    body->SetInt("reason", reason);
    SendState(id, "interrupted", body);
  } else {
    d.interrupted = false;
    SendState(id, aItem->IsPaused() ? "paused" : "active", body);
    return;
  }
  // It may have been the last one its closed tab was kept for.
  CloseIfLingering(browserId);
}

bool HasActiveDownloads(int aBrowserId) {
  for (auto& [id, d] : gDownloads) {
    if (d.browserId == aBrowserId && !d.interrupted) return true;
  }
  return false;
}

void ForgetDownloads(int aBrowserId) {
  gStarted.remove_if(
      [&](const Started& s) { return s.browserId == aBrowserId; });
  for (auto it = gDownloads.begin(); it != gDownloads.end();) {
    if (it->second.browserId != aBrowserId) {
      ++it;
      continue;
    }
    // Dropping an unanswered one calls UpdateDownload: take it out first.
    auto node = gDownloads.extract(it++);
    SendState(node.key(), "gone");
  }
}

bool DownloadCommand(const std::string& aType, UIDict aMsg) {
  if (aType != "downloadAccept" && aType != "downloadPause" &&
      aType != "downloadResume" && aType != "downloadCancel") {
    return false;
  }
  int id = aMsg->GetInt("downloadId");
  auto it = gDownloads.find(id);
  if (it == gDownloads.end()) {
    Log(1, "%s: download %d is gone", aType.c_str(), id);
    SendState(id, "gone");
    return true;
  }
  Download& d = it->second;
  if (aType == "downloadAccept") {
    CefString path = aMsg->GetString("path");
    if (d.before && !path.empty()) {
      auto before = std::move(d.before);
      before->Continue(path, false);
    }
  } else if (aType == "downloadPause") {
    if (d.control) d.control->Pause();
  } else if (aType == "downloadResume") {
    if (d.control) d.control->Resume();
  } else {
    int browserId = d.browserId;
    CefRefPtr<CefDownloadItemCallback> control = d.control;
    if (d.interrupted) {
      // Chromium won't report this one again.
      auto node = gDownloads.extract(it);
      if (control) control->Cancel();
      SendState(id, "canceled");
      CloseIfLingering(browserId);
      return true;
    }
    if (!control) d.cancelWanted = true;
    // Dropped unanswered: Chromium cancels it, and UpdateDownload may forget
    // it before this returns.
    CefRefPtr<CefBeforeDownloadCallback> before = std::move(d.before);
    before = nullptr;
    if (control) control->Cancel();
  }
  return true;
}

void StartDownload(CefRefPtr<CefBrowser> aBrowser, const std::string& aUrl,
                   int aToken) {
  gStarted.push_back(Started{aBrowser->GetIdentifier(), aUrl, aToken});
  aBrowser->GetHost()->StartDownload(aUrl);
}

}  // namespace dhyana
