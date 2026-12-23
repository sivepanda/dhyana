/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The renderer half of protected media: watches
// navigator.requestMediaKeySystemAccess, so Gecko hears when a page can't
// have the DRM it asked for and can open the page in a Gecko tab.

#ifndef DhanyaHelperMedia_h
#define DhanyaHelperMedia_h

#include "include/cef_app.h"

namespace dhanya {

CefRefPtr<CefApp> CreateMediaApp();

}  // namespace dhanya

#endif
