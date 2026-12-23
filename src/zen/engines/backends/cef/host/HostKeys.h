/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef DhyanaHostKeys_h
#define DhyanaHostKeys_h

#include <stddef.h>
#include <stdint.h>

#include <string>

namespace dhyana {

struct KeyIds {
  uint32_t domCode = 0;     // Chromium DomCode (USB usage), 0 if unknown
  uint32_t domKey = 0;      // Chromium encoded DomKey, 0 if unknown
  uint32_t xkbKeycode = 0;  // for the legacy native_key_code
};

// aKey / aCode: DOM KeyboardEvent.key and .code.
KeyIds LookupKey(const std::string& aKey, const std::string& aCode);

}  // namespace dhyana

#endif
