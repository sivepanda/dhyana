/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Protected media (EME) in dhanya-cef-host: whether pages may use DRM, and
// telling Gecko when a page asked for a DRM system it didn't get.
// See HOST_PROTOCOL.md, "Media: protected content".

#ifndef DhanyaHostMedia_h
#define DhanyaHostMedia_h

#include <string>

#include "include/cef_frame.h"
#include "include/cef_process_message.h"
#include "include/cef_request_context.h"
#include "include/cef_request_context_handler.h"

namespace dhanya {

// Turns Chromium's "protected content" setting on or off for a context, as
// Gecko asked in HELLO (DHANYA_GECKO_ALLOW_EME). Off: every DRM key system
// is refused and only ClearKey works. Needs an initialized context.
void ApplyEmePref(CefRefPtr<CefRequestContext> aContext);

// Applies it as soon as the context it is given to is initialized.
CefRefPtr<CefRequestContextHandler> NewMediaContextHandler();

// The global context can't have a handler: main() calls this when CEF's
// context is initialized, and the HELLO handler when the flags are known.
void OnGlobalContextReady();
void OnGeckoFlagsKnown();

// A message from the renderer hook (../helper/HelperMedia.cpp). Sends
// EME_BLOCKED for view aViewId. False if the message isn't for us.
bool HandleMediaProcessMessage(uint32_t aViewId, CefRefPtr<CefFrame> aFrame,
                               CefRefPtr<CefProcessMessage> aMessage);

}  // namespace dhanya

#endif
