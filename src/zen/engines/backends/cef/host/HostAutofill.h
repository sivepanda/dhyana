/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Passwords and autofill: relays between the script that dhyana-cef-helper
// runs in each page's isolated world (../helper/AutofillContent.js) and Gecko.
// See ../HOST_PROTOCOL.md, "Passwords and autofill". UI thread only.

#ifndef DhyanaHostAutofill_h
#define DhyanaHostAutofill_h

#include <stdint.h>

#include <string>

#include "include/cef_frame.h"
#include "include/cef_process_message.h"

namespace dhyana {

class HostView;

// DHYANA_CAP_AUTOFILL, or 0 if this CEF has no isolated worlds.
uint32_t AutofillCapability();

// A process message from the renderer of aFrame. False if it isn't ours.
bool HandleAutofillMessage(HostView& aView, CefRefPtr<CefFrame> aFrame,
                           CefProcessId aSource,
                           CefRefPtr<CefProcessMessage> aMessage);

// AUTOFILL_COMMAND.
void SendAutofillCommand(HostView& aView, const std::string& aFrameId,
                         const std::string& aDocumentId,
                         const std::string& aOrigin, const std::string& aJson);

// Asks every frame to describe its forms again (Gecko missed the first time).
void RescanAutofill(HostView& aView);

}  // namespace dhyana

#endif
