/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Firefox's stand-ins for blocked trackers (HOST_PROTOCOL.md, Stand-ins): the
// answer to the request, and the scripts that put a placeholder in the page.

#ifndef dhyana_HostStandIns_h
#define dhyana_HostStandIns_h

#include <memory>
#include <string>

#include "TrackerVerdicts.h"
#include "include/cef_frame.h"
#include "include/cef_process_message.h"
#include "include/cef_resource_handler.h"

namespace dhyana {

class HostView;

// Where a held request finds its stand-in when it goes on.
using StandInSlot = std::shared_ptr<StandInPtr>;

// Nothing is sent to the tracker. IO thread.
CefRefPtr<CefResourceHandler> AnswerWith(StandInPtr aStandIn,
                                         CefRefPtr<CefRequest> aRequest);

// Runs its script, if any, in the frame that has the embed: the main frame, or
// the parent of a frame that asked. UI thread.
void RunStandInScript(CefRefPtr<CefFrame> aFrame, bool aIsFrameLoad,
                      const StandIn& aStandIn);

// Gecko's `standIn` command: a message for a frame's scripts.
void SendToStandIn(HostView& aView, const std::string& aFrameId,
                   const std::string& aJson);

// What a script sends to Gecko. False if the message isn't one.
bool HandleStandInMessage(HostView& aView, CefRefPtr<CefFrame> aFrame,
                          CefProcessId aSource,
                          CefRefPtr<CefProcessMessage> aMessage);

}  // namespace dhyana

#endif
