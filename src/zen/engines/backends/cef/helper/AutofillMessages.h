/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Process messages between dhanya-cef-host (../host/HostAutofill.cpp) and
// dhanya-cef-helper's renderer (AutofillRenderer.cpp).

#ifndef DhanyaAutofillMessages_h
#define DhanyaAutofillMessages_h

namespace dhanya {

// Renderer to browser: kind (int, DhanyaAutofillKind), documentId, the
// renderer's own origin, x, y, width, height (int, CefFrame's local root
// coordinates), json.
constexpr char kAutofillEventMessage[] = "dhanya-autofill-event";
constexpr unsigned kAutofillEventArgs = 8;

// Browser to renderer: documentId, origin, json.
constexpr char kAutofillCommandMessage[] = "dhanya-autofill-command";
constexpr unsigned kAutofillCommandArgs = 3;

// Browser to renderer: no arguments.
constexpr char kAutofillRescanMessage[] = "dhanya-autofill-rescan";

}  // namespace dhanya

#endif
