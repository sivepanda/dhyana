/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "CefFeatures.h"

#include "include/internal/cef_types.h"

namespace zen::cefhost {

#ifdef CEF_HAS_REQUEST_CHECKS
const bool kCefHasRequestChecks = true;
#else
const bool kCefHasRequestChecks = false;
#endif

#ifdef CEF_HAS_PRIVATE_FINGERPRINTING
const bool kCefHasPrivateFingerprinting = true;
#else
const bool kCefHasPrivateFingerprinting = false;
#endif

#ifdef CEF_HAS_NORMAL_WINDOW_FINGERPRINTING
const bool kCefHasNormalWindowFingerprinting = true;
#else
const bool kCefHasNormalWindowFingerprinting = false;
#endif

#ifdef CEF_HAS_PARTITIONED_THIRD_PARTY_COOKIES
const bool kCefCanPartitionCookies = true;
#else
const bool kCefCanPartitionCookies = false;
#endif

}  // namespace zen::cefhost
