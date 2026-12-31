/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Process messages of the stand-ins' scripts between dhyana-cef-host
// (../host/HostStandIns.cpp) and dhyana-cef-helper (StandInRenderer.cpp).

#ifndef DhyanaStandInMessages_h
#define DhyanaStandInMessages_h

namespace dhyana {

// Browser to renderer: the script (string).
constexpr char kStandInRunMessage[] = "dhyana-stand-in-run";

// Both ways: JSON (string).
constexpr char kStandInMessage[] = "dhyana-stand-in";

}  // namespace dhyana

#endif
