/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_CefFeatures_h
#define mozilla_zen_CefFeatures_h

namespace zen::cefhost {

/** This build's CEF has patches/cef-request-checks.diff. */
extern const bool kCefHasRequestChecks;

/** This build's CEF has patches/cef-private-fingerprinting.diff. */
extern const bool kCefHasPrivateFingerprinting;

/** The same, in a version that also has a switch for normal windows. */
extern const bool kCefHasNormalWindowFingerprinting;

/** This build's CEF has patches/cef-partitioned-cookies.diff. */
extern const bool kCefCanPartitionCookies;

}  // namespace zen::cefhost

#endif  // mozilla_zen_CefFeatures_h
