/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Chrome extensions in Blink tabs (../HOST_PROTOCOL.md, "Extensions"). Needs
// our CEF patch (patches/cef-extensions.diff). Off unless Gecko's settings have
// an "extensions" line. UI thread only, except where noted.

#ifndef DhyanaHostExtensions_h
#define DhyanaHostExtensions_h

#include <string>

#include "HostUI.h"
#include "include/cef_browser_process_handler.h"
#include "include/cef_command_line.h"

namespace dhyana {

class HostView;

#ifdef CEF_HAS_EXTENSION_HANDLER
constexpr bool kExtensionsSupported = true;
// Null while extensions are off.
CefRefPtr<CefExtensionHandler> GetHostExtensionHandler();
#else
constexpr bool kExtensionsSupported = false;
#endif

// Before CefInitialize: writes Chromium's policy file and returns its folder,
// for CefSettings::chrome_policy_id. Empty while extensions are off.
std::string StartExtensions();
// Whether there may be data of extensions on disk, also while they are off.
bool HasExtensionData();
void AppendExtensionSwitches(CefRefPtr<CefCommandLine> aCommandLine);

// The "extensions" line may have changed.
void UpdateExtensions();
// A normal or private context is ready.
void WatchExtensions(CefRefPtr<CefRequestContext> aContext);
// The last view of a private context closed: let go of it.
void UnwatchExtensions(CefRefPtr<CefRequestContext> aContext);

// Commands for the process (view 0) and for one view. False: not one of ours.
bool ExtensionCommand(const std::string& aType, UIDict aMsg);
bool ExtensionViewCommand(HostView* aView, const std::string& aType,
                          UIDict aMsg);
void ExtensionViewCreated(HostView* aView);
void ExtensionViewClosed(int aBrowserId);

}  // namespace dhyana

#endif
