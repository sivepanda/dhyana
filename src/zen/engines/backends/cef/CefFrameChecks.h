/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_CefFrameChecks_h
#define mozilla_zen_CefFrameChecks_h

#include "CefHostMessages.h"

// Checks of the frame buffer setups dhanya-cef-host sends. The host is the
// less trusted process: a bad size, stride or offset must never make Gecko
// read outside a buffer (SIGBUS on a short memfd, a GPU fault on a short
// dmabuf). Each returns nullptr if the setup is fine, else why not.

namespace zen::cefhost {

/** Largest frame side accepted, in device px. */
constexpr uint32_t kMaxFrameSide = 16384;

/** FRAME_SHM_SETUP with its memfd (aFd). The memfd must be at least as
 * large as its two halves and sealed against shrinking. */
const char* CheckShmSetup(const InMessage& aMsg, int aFd);

/** FRAME_DMABUF_SETUP, with aMsg.mFds still attached (one per plane). */
const char* CheckDmabufSetup(const InMessage& aMsg, uint32_t aMaxSlots);

}  // namespace zen::cefhost

#endif  // mozilla_zen_CefFrameChecks_h
