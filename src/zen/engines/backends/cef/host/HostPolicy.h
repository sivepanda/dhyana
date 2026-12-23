/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef dhyana_HostPolicy_h
#define dhyana_HostPolicy_h

#include <string>
#include <vector>

#include "include/cef_browser_process_handler.h"
#include "include/cef_command_line.h"
#include "include/cef_request_context.h"

namespace dhyana {

// Zen's privacy settings as Chromium settings (HOST_PROTOCOL.md, Privacy).
//
// Gecko sends PRIVACY_POLICY right after HELLO. main() reads both before
// CefInitialize, so Chromium's first request already obeys them, and SetPolicy
// runs again whenever a setting changes.

// "key=value" lines; also the format of CLEAR_DATA. Later lines win.
std::string TextValue(const std::string& aText, const char* aKey);

// Any thread before CefInitialize, then UI thread only.
// False, and nothing changes, if the proxy differs from the one this process
// started with: Chromium can't change it without a gap.
bool SetPolicy(const std::string& aText);
bool PolicyIs(const char* aKey, const char* aValue);
std::string PolicyValue(const char* aKey);

// Fixed switches: features that contact Google, and GPC support.
void AppendPrivacySwitches(CefRefPtr<CefCommandLine> aCommandLine);
// Defaults for every profile, including ones CEF makes for itself.
void RegisterPrivacyDefaults(cef_preferences_type_t aType,
                             CefRawPtr<CefPreferenceRegistrar> aRegistrar);
// UI thread, after CefInitialize. aContext null: process-wide settings. False
// if Chromium refused one of Zen's settings: don't load anything then.
bool ApplyPolicy(CefRefPtr<CefRequestContext> aContext, bool aPrivate);

// Adds names to a comma-separated switch, keeping what is there.
void MergeSwitch(CefRefPtr<CefCommandLine> aCommandLine, const char* aSwitch,
                 const char* aNames);

}  // namespace dhyana

#endif
