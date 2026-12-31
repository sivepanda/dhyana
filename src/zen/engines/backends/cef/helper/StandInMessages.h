/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Process messages about privacy between dhyana-cef-host and dhyana-cef-helper:
// the stand-ins' scripts (../host/HostStandIns.cpp, StandInRenderer.cpp), and
// sites without fingerprinting protection (HostView.cpp, DhyanaCefHelper.cpp).

#ifndef DhyanaStandInMessages_h
#define DhyanaStandInMessages_h

namespace dhyana {

// Browser to renderer: the script (string).
constexpr char kStandInRunMessage[] = "dhyana-stand-in-run";

// Both ways: JSON (string).
constexpr char kStandInMessage[] = "dhyana-stand-in";

// Browser to renderer: for CefSetWindowNoiseExceptions (string).
constexpr char kNoiseExceptionsMessage[] = "dhyana-noise-exceptions";

}  // namespace dhyana

#endif
