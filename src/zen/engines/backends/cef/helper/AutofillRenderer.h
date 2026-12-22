/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The renderer half of passwords and autofill: runs AutofillContent.js in an
// isolated world of every http(s) frame.

#ifndef DhanyaAutofillRenderer_h
#define DhanyaAutofillRenderer_h

#include "include/cef_app.h"

namespace dhanya {

// The CefApp of renderer processes, or null if this CEF can't do it.
CefRefPtr<CefApp> CreateAutofillApp();

}  // namespace dhanya

#endif
