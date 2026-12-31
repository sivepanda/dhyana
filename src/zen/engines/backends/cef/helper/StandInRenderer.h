/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef DhyanaStandInRenderer_h
#define DhyanaStandInRenderer_h

#include "include/cef_app.h"

namespace dhyana {

// Runs the scripts of Firefox's stand-ins for blocked embeds in the isolated
// world of the frame that has them. Null if this CEF has no isolated worlds.
CefRefPtr<CefApp> CreateStandInApp();

}  // namespace dhyana

#endif
