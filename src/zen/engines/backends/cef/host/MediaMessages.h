/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// What dhanya-cef-helper's renderer hook sends dhanya-cef-host.

#ifndef DhanyaMediaMessages_h
#define DhanyaMediaMessages_h

#include <string>

namespace dhanya {

// One string argument: the key system.
inline constexpr char kEmeBlockedMessage[] = "dhanya.emeBlocked";

// The DRM systems worth telling Gecko about. Names with a suffix
// ("com.microsoft.playready.recommendation") are reported by their family.
inline constexpr const char* kReportedKeySystems[] = {
    "com.widevine.alpha", "com.microsoft.playready"};

inline bool IsReportedKeySystem(const std::string& aName) {
  for (const char* s : kReportedKeySystems) {
    if (aName == s) return true;
  }
  return false;
}

// The family aName belongs to, or null.
inline const char* KeySystemFamily(const std::string& aName) {
  for (const char* s : kReportedKeySystems) {
    std::string family(s);
    if (aName == family || aName.compare(0, family.size() + 1, family + ".") == 0) {
      return s;
    }
  }
  return nullptr;
}

}  // namespace dhanya

#endif
