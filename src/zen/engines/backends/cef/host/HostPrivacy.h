/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef dhyana_HostPrivacy_h
#define dhyana_HostPrivacy_h

#include <string>

#include "HostCommon.h"
#include "include/cef_resource_request_handler.h"

namespace dhyana {

class HostView;

// Requests and replies of the privacy range (HOST_PROTOCOL.md, Privacy).

// PRIVACY_POLICY after startup, CLEAR_DATA, NAVIGATION_VERDICT. UI thread.
void HandlePrivacyMessage(uint32_t aType, const DhyanaPrivacy& aBody,
                          const std::string& aText);

// Holds a request until Gecko has checked it: page and frame navigations
// against Safe Browsing, third-party requests against the tracker lists. Null
// if nothing has to be checked. Gecko may give a page another URL, without its
// link tracking parameters. aView null: a worker. IO thread.
CefRefPtr<CefResourceRequestHandler> RequestChecker(
    CefRefPtr<HostView> aView, CefRefPtr<CefRequest> aRequest, bool aNavigation,
    uint32_t aContainer, bool aPrivate);

// The host is stopping, or Gecko is gone: nothing that waits may load.
void StopRequestChecks();

// Pages an engine tab never shows: local files, and Chromium's own pages
// (Gecko has its own settings; chrome://net-export and others leak state).
bool IsForbiddenURL(const std::string& aUrl);

// A page or frame of a normal (not private) view is about to load. Clearing
// needs to know where it may have stored something. Kept in memory only.
void NoteVisit(const std::string& aUrl);

// Tells Gecko how the page was really loaded (SECURITY_STATE), if it changed.
void SendSecurityState(uint32_t aViewId, CefRefPtr<CefBrowser> aBrowser,
                       int64_t& aLast);

}  // namespace dhyana

#endif
