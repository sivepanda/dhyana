/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Drag and drop between a page and the rest of the desktop. Gecko runs the
// drag (../HOST_PROTOCOL.md, "Browser UI"); this turns its messages into CEF
// calls and back. UI thread only.

#ifndef DhyanaHostDrag_h
#define DhyanaHostDrag_h

#include <string>

#include "HostUI.h"
#include "include/cef_render_handler.h"

namespace dhyana {

class HostView;

// The page starts a drag: dragStart. False if Gecko can't run it.
bool StartDrag(HostView* aView, CefRefPtr<CefDragData> aData, uint32_t aOps);

// dragEnter, dragOver, dragLeave, drop, dragEnd, dragFile. False if aType is
// none of them.
bool DragCommand(HostView* aView, const std::string& aType, UIDict aMsg);

}  // namespace dhyana

#endif
