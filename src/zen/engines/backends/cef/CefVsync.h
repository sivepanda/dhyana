/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_CefVsync_h
#define mozilla_zen_CefVsync_h

#include "mozilla/Mutex.h"
#include "mozilla/RefPtr.h"
#include "mozilla/VsyncDispatcher.h"
#include "nsTArray.h"

namespace zen {

class CefHost;

/**
 * @brief Drives Blink views' frames from Gecko's display vsync
 * (HOST_PROTOCOL.md, "Vsync-driven frames").
 *
 * Observes Gecko's global vsync dispatcher, and only while at least one
 * shown view wants it: no cost without a visible Blink tab. NotifyVsync
 * runs on the vsync thread and sends BEGIN_FRAME to each such view straight
 * to the host's socket, so a busy Gecko main thread doesn't delay frames.
 */
class CefVsync final : public mozilla::VsyncObserver {
 public:
  NS_INLINE_DECL_THREADSAFE_REFCOUNTING(CefVsync, override)

  CefVsync() = default;

  /** The host to send to, once it said it takes BEGIN_FRAME; null stops
   * sending. Main thread. */
  void SetHost(CefHost* aHost);

  /** Whether a view gets BEGIN_FRAMEs (it is shown and was created for
   * them). Main thread. */
  void SetView(uint32_t aViewId, bool aWants);

  /** Unregisters and forgets everything. Main thread. */
  void Shutdown();

  void NotifyVsync(const mozilla::VsyncEvent& aVsync) override;

  uint64_t VsyncCount() const { return mVsyncs; }

 private:
  ~CefVsync() = default;
  void UpdateRegistration();

  mozilla::Mutex mLock{"CefVsync::mLock"};
  RefPtr<CefHost> mHost MOZ_GUARDED_BY(mLock);
  nsTArray<uint32_t> mViews MOZ_GUARDED_BY(mLock);
  RefPtr<mozilla::VsyncDispatcher> mDispatcher;  // main thread; set = registered
  mozilla::Atomic<uint64_t> mVsyncs{0};
};

}  // namespace zen

#endif  // mozilla_zen_CefVsync_h
