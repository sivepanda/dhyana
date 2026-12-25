/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Vim navigation in the page: runs src/zen/find/ZenVimNavigationPage.js in an
// isolated world of the frames that Gecko sends its commands to, from the
// first command on.

#ifndef DhyanaNavigationRenderer_h
#define DhyanaNavigationRenderer_h

#include "include/cef_app.h"

namespace dhyana {

// The CefApp of renderer processes, or null if this CEF can't do it.
CefRefPtr<CefApp> CreateNavigationApp();

}  // namespace dhyana

#endif
