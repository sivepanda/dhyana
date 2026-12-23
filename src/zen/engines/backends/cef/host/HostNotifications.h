/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Web notifications, shown by Gecko's alerts service (../HOST_PROTOCOL.md,
// "Browser UI"). Needs our CEF patch (patches/cef-notifications.diff); with a
// stock CEF Chromium shows them itself. UI thread only.

#ifndef DhyanaHostNotifications_h
#define DhyanaHostNotifications_h

#include <string>

#include "HostUI.h"
#include "include/cef_browser_process_handler.h"

namespace dhyana {

#ifdef CEF_HAS_NOTIFICATION_HANDLER
constexpr bool kHasNotifications = true;
CefRefPtr<CefNotificationHandler> CreateNotificationHandler();
#else
constexpr bool kHasNotifications = false;
#endif

// notificationClick, notificationClosed. False if aType is none of them.
bool NotificationCommand(const std::string& aType, UIDict aMsg);

}  // namespace dhyana

#endif
