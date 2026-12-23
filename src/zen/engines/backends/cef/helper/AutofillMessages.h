/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Process messages between dhyana-cef-host (../host/HostAutofill.cpp) and
// dhyana-cef-helper's renderer (AutofillRenderer.cpp).

#ifndef DhyanaAutofillMessages_h
#define DhyanaAutofillMessages_h

namespace dhyana {

// Renderer to browser: kind (int, DhyanaAutofillKind), documentId, the
// renderer's own origin, x, y, width, height (int, CefFrame's local root
// coordinates), json.
constexpr char kAutofillEventMessage[] = "dhyana-autofill-event";
constexpr unsigned kAutofillEventArgs = 8;

// Browser to renderer: documentId, origin, json.
constexpr char kAutofillCommandMessage[] = "dhyana-autofill-command";
constexpr unsigned kAutofillCommandArgs = 3;

// Browser to renderer: no arguments.
constexpr char kAutofillRescanMessage[] = "dhyana-autofill-rescan";

}  // namespace dhyana

#endif
