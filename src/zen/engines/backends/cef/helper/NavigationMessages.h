/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Process messages of vim navigation between dhyana-cef-host
// (../host/HostNavigation.cpp) and dhyana-cef-helper's renderer
// (NavigationRenderer.cpp).

#ifndef DhyanaNavigationMessages_h
#define DhyanaNavigationMessages_h

namespace dhyana {

// Browser to renderer: id (int), the command (JSON, string).
constexpr char kNavigationCommandMessage[] = "dhyana-navigation-command";

// Renderer to browser: id (int). This frame couldn't do it.
constexpr char kNavigationRefusedMessage[] = "dhyana-navigation-refused";

// Renderer to browser: a <select> got the focus. No arguments.
constexpr char kNavigationFieldMessage[] = "dhyana-navigation-field";

// Renderer to browser, for link hints: what the script says (string), its data
// (string), and a point relative to the frame's local root in DIP (2 ints).
constexpr char kNavigationAnswerMessage[] = "dhyana-navigation-answer";

}  // namespace dhyana

#endif
