/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Downloads. Chromium transfers, Gecko decides where to and shows them
// (../HOST_PROTOCOL.md, "Browser UI"). They belong to the process, not to a
// view: closing the tab doesn't stop them. UI thread only.

#ifndef DhanyaHostDownloads_h
#define DhanyaHostDownloads_h

#include <string>

#include "HostUI.h"
#include "include/cef_download_handler.h"

namespace dhanya {

struct DownloadOrigin {
  uint32_t viewId;
  uint32_t contextId;
  bool isPrivate;
  bool blank;  // the view has shown no page: it was opened for the download
  std::string pageUrl;
};

// CefDownloadHandler::OnBeforeDownload. False: no Gecko UI, cancel.
bool AskDownload(CefRefPtr<CefBrowser> aBrowser, const DownloadOrigin& aFrom,
                 CefRefPtr<CefDownloadItem> aItem, const CefString& aName,
                 CefRefPtr<CefBeforeDownloadCallback> aCallback);
void UpdateDownload(CefRefPtr<CefBrowser> aBrowser,
                    CefRefPtr<CefDownloadItem> aItem,
                    CefRefPtr<CefDownloadItemCallback> aCallback);
// Downloads that need aBrowserId alive: CEF reports nothing without it.
bool HasActiveDownloads(int aBrowserId);
// The browser is gone, and so are its downloads.
void ForgetDownloads(int aBrowserId);
// downloadAccept, downloadPause, downloadResume, downloadCancel. False if
// aType is none of them.
bool DownloadCommand(const std::string& aType, UIDict aMsg);
// Starts one from Gecko; aToken comes back in its downloadStart.
void StartDownload(CefRefPtr<CefBrowser> aBrowser, const std::string& aUrl,
                   int aToken);

}  // namespace dhanya

#endif
