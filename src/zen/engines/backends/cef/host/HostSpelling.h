/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_HostSpelling_h
#define mozilla_zen_HostSpelling_h

#include <string>

namespace dhyana {

// Chromium downloads its spelling dictionary (en-US, whatever the browser's
// language is) from Google unless <root cache>/Dictionaries has it. This puts
// the one we ship for the browser's language there. Call it before
// CefInitialize.
void InstallDictionary();

// The language to check spelling in, like "en-US". Empty if we ship no
// dictionary for the browser's language. Then Chromium doesn't check: it would
// download one, or mark every word of a page in that language as wrong.
const std::string& SpellingLanguage();

}  // namespace dhyana

#endif
