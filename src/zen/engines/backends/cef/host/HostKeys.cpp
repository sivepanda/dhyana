/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// DOM KeyboardEvent.key / .code strings -> Chromium's DomKey / DomCode
// values, from the tables CEF ships, so they follow every CEF update.

#include "HostKeys.h"

#include <string.h>

#include <string>
#include <unordered_map>

namespace dhyana {

namespace {

struct CodeEntry {
  const char* name;
  uint32_t usb;
  uint32_t xkb;
};

#define DOM_CODE(usb, evdev, xkb, win, mac, code, id) {code, usb, xkb}
#define DOM_CODE_DECLARATION const CodeEntry kCodes[] =
#include "include/base/internal/cef_dom_code_data.inc"
#undef DOM_CODE
#undef DOM_CODE_DECLARATION

struct KeyEntry {
  const char* name;
  uint32_t value;
};

// Same encoding as cef_types_keyboard_codes.h.
#define DOM_KEY_MAP_DECLARATION_START const KeyEntry kKeys[] = {
#define DOM_KEY_UNI(key, id, value) {key, (1u << 22) | (value)},
#define DOM_KEY_MAP(key, id, value) {key, (1u << 21) | (value)},
#define DOM_KEY_MAP_DECLARATION_END };
#include "include/base/internal/cef_dom_key_data.inc"
#undef DOM_KEY_MAP_DECLARATION_START
#undef DOM_KEY_UNI
#undef DOM_KEY_MAP
#undef DOM_KEY_MAP_DECLARATION_END

constexpr uint32_t kUnicodeFlag = 1u << 22;

struct Tables {
  std::unordered_map<std::string, const CodeEntry*> codes;
  std::unordered_map<std::string, uint32_t> keys;
  Tables() {
    for (const CodeEntry& c : kCodes) {
      if (c.name) codes.emplace(c.name, &c);
    }
    for (const KeyEntry& k : kKeys) {
      keys.emplace(k.name, k.value);
    }
  }
};

const Tables& GetTables() {
  static const Tables* sTables = new Tables();
  return *sTables;
}

// The code point if aStr is exactly one UTF-8 encoded character, else 0.
uint32_t SingleCodePoint(const std::string& aStr) {
  const unsigned char* s = reinterpret_cast<const unsigned char*>(aStr.data());
  size_t n = aStr.size();
  if (n == 0) return 0;
  uint32_t cp;
  size_t len;
  if (s[0] < 0x80) {
    cp = s[0];
    len = 1;
  } else if ((s[0] & 0xE0) == 0xC0) {
    cp = s[0] & 0x1F;
    len = 2;
  } else if ((s[0] & 0xF0) == 0xE0) {
    cp = s[0] & 0x0F;
    len = 3;
  } else if ((s[0] & 0xF8) == 0xF0) {
    cp = s[0] & 0x07;
    len = 4;
  } else {
    return 0;
  }
  if (len != n) return 0;
  for (size_t i = 1; i < len; ++i) {
    if ((s[i] & 0xC0) != 0x80) return 0;
    cp = (cp << 6) | (s[i] & 0x3F);
  }
  return cp;
}

}  // namespace

KeyIds LookupKey(const std::string& aKey, const std::string& aCode) {
  const Tables& t = GetTables();
  KeyIds ids;
  auto c = t.codes.find(aCode);
  if (c != t.codes.end()) {
    ids.domCode = c->second->usb;
    ids.xkbKeycode = c->second->xkb;
  }
  auto k = t.keys.find(aKey);
  if (k != t.keys.end()) {
    ids.domKey = k->second;
  } else if (uint32_t cp = SingleCodePoint(aKey)) {
    ids.domKey = kUnicodeFlag | cp;
  }
  return ids;
}

}  // namespace dhyana
